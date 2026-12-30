import { execute, query } from "../config/db.js";
import { leadSchema } from "../schema/lead.schema.js";
import { mapRow } from "./mapRow.js";
import { phoneDigitKeys, phoneLookupKeys } from "../services/leads/phoneNumber.service.js";
import { removeFollowUpTaskJobs } from "../services/queue/enqueue.js";

const { table, columns, updatable } = leadSchema;
const UPDATABLE = new Set(updatable);

const parseJson = (value, fallback) => {
    if (value == null || value === "") return fallback;
    if (typeof value === "object") return value;
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
};

const toLead = (row) => {
    const mapped = mapRow(row);
    if (!mapped) return null;
    mapped.tags = parseJson(row.tags, []);
    mapped.metadata = parseJson(row.metadata, {});
    mapped.segment_attributes = parseJson(row.segment_attributes, {});
    mapped.attempt_counters = parseJson(row.attempt_counters, { email: 0, voice: 0, total: 0 });
    mapped.email_consent = parseJson(row.email_consent, null);
    mapped.voice_consent = parseJson(row.voice_consent, null);
    mapped.whatsapp_consent = parseJson(row.whatsapp_consent, null);
    if (row.callback_id || row.callback_due_at || row.callback_due) {
        mapped.callback = {
            id: row.callback_id || null,
            due_at: row.callback_due_at || row.callback_due || null,
            status: row.callback_status || "OPEN",
            sla_status: row.callback_sla_status || "ON_TRACK",
            notes: row.callback_notes || null,
            rep_name: row.callback_rep_name || mapped.assigned_rep_name || null,
        };
    } else {
        mapped.callback = null;
    }
    const openCount = Number(row.email_open_count ?? mapped.email_open_count ?? 0);
    mapped.email_open_count = Number.isFinite(openCount) ? openCount : 0;
    mapped.email_opened = mapped.email_open_count > 0 || Boolean(row.email_opened_at);
    mapped.email_opened_at = row.email_opened_at || null;
    return mapped;
};

const serialize = (key, value) => {
    const jsonKeys = [
        "tags",
        "metadata",
        "segment_attributes",
        "attempt_counters",
        "email_consent",
        "voice_consent",
        "whatsapp_consent",
    ];
    if (jsonKeys.includes(key) && value != null && typeof value !== "string") {
        return JSON.stringify(value);
    }
    return value;
};

function flagValue(value) {
    if (value === true || value === 1 || value === "1") return 1;
    if (value === false || value === 0 || value === "0") return 0;
    return null;
}

export function buildLeadWhere(orgId, filters = {}) {
    const where = ["l.organization_id = ?"];
    const params = [orgId];
    const source = String(filters.source || "").trim();
    const status = String(filters.status || "").trim();
    const health = String(filters.health || "").trim().toUpperCase();
    const emailConsent = String(filters.emailConsent || filters.email_consent || "").trim().toUpperCase();
    const minPriority = filters.minPriority ?? filters.min_priority;
    const doNotContact = flagValue(filters.doNotContact ?? filters.do_not_contact);
    const q = String(filters.q || "").trim();

    const sourceGroup = String(filters.sourceGroup || filters.source_group || "").trim().toLowerCase();
    const isSellbirdExpr = `(
        UPPER(COALESCE(l.source, '')) = 'SELLBIRD_PROSPECTING'
        OR UPPER(COALESCE(l.source, '')) LIKE '%SELLBIRD%'
        OR LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.metadata, '$.prospecting_source')), '')) = 'sellbird_prospecting'
    )`;

    if (sourceGroup === "sellbird") {
        where.push(isSellbirdExpr);
    } else if (sourceGroup === "ase") {
        where.push(`NOT ${isSellbirdExpr}`);
    }

    if (source) {
        const sources = source
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        const includesSellbird = sources.some((s) => s.toUpperCase() === "SELLBIRD_PROSPECTING");
        if (sources.length === 1 && !includesSellbird) {
            where.push("l.source = ?");
            params.push(sources[0]);
        } else if (sources.length >= 1) {
            const placeholders = sources.map(() => "?").join(", ");
            if (includesSellbird) {
                where.push(
                    `(l.source IN (${placeholders}) OR JSON_UNQUOTE(JSON_EXTRACT(l.metadata, '$.prospecting_source')) = 'sellbird_prospecting')`
                );
            } else {
                where.push(`l.source IN (${placeholders})`);
            }
            params.push(...sources);
        }
    }
    if (status) {
        where.push("l.status = ?");
        params.push(status);
    }
    if (health) {
        where.push("l.health = ?");
        params.push(health);
    }
    if (minPriority !== null && minPriority !== undefined && minPriority !== "") {
        where.push("l.priority >= ?");
        params.push(Number(minPriority));
    }
    if (filters.priority !== null && filters.priority !== undefined && filters.priority !== "") {
        where.push("l.priority = ?");
        params.push(Number(filters.priority));
    }
    if (emailConsent) {
        where.push("JSON_UNQUOTE(JSON_EXTRACT(l.email_consent, '$.status')) = ?");
        params.push(emailConsent);
    }
    if (doNotContact !== null) {
        where.push("l.do_not_contact = ?");
        params.push(doNotContact);
    }
    if (filters.assigned_rep_id) {
        where.push("l.assigned_rep_id = ?");
        params.push(Number(filters.assigned_rep_id));
    }
    if (q) {
        const like = `%${q}%`;
        where.push("(l.name LIKE ? OR l.email LIKE ? OR l.company LIKE ? OR l.phone LIKE ?)");
        params.push(like, like, like, like);
    }

    return { whereSql: where.join(" AND "), params };
}

export const Lead = {
    async findById(id, orgId = null) {
        const selected = columns.split(",").map((column) => `l.${column.trim()}`).join(", ");
        let sql = `SELECT ${selected}, u.fullName AS assigned_rep_name,
                     cb.id AS callback_id,
                     cb.due_at AS callback_due_at,
                     cb.status AS callback_status,
                     cb.sla_status AS callback_sla_status,
                     cb.notes AS callback_notes,
                     cb_u.fullName AS callback_rep_name
             FROM ${table} l
             LEFT JOIN users u ON u.id = COALESCE(l.assigned_rep_id, l.user_id)
             LEFT JOIN (
                 SELECT c1.id, c1.lead_id, c1.due_at, c1.status, c1.sla_status, c1.notes, c1.assigned_rep_id
                 FROM callbacks c1
                 INNER JOIN (
                     SELECT lead_id, MAX(id) AS max_id
                     FROM callbacks
                     WHERE status NOT IN ('COMPLETED', 'CANCELLED', 'CANCELED')
                     GROUP BY lead_id
                 ) c2 ON c1.id = c2.max_id
             ) cb ON cb.lead_id = l.id
             LEFT JOIN users cb_u ON cb.assigned_rep_id = cb_u.id
             WHERE l.id = ?`;
        const params = [id];
        if (orgId) {
            sql += ` AND l.organization_id = ?`;
            params.push(orgId);
        }
        sql += ` LIMIT 1`;
        const rows = await query(sql, params);
        return toLead(rows[0]);
    },

    async findByEmail(orgId, email) {
        const rows = await query(
            `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND email = ? LIMIT 1`,
            [orgId, String(email).toLowerCase().trim()]
        );
        return toLead(rows[0]);
    },

    async findByEmailAnyOrg(email) {
        if (!email) return null;
        const rows = await query(
            `SELECT ${columns} FROM ${table} WHERE email = ? ORDER BY id DESC LIMIT 1`,
            [String(email).toLowerCase().trim()]
        );
        return toLead(rows[0]);
    },

    async findByPhone(orgId, phone) {
        if (!phone) return null;
        const keys = phoneLookupKeys(phone);
        if (!keys.length) return null;
        const placeholders = keys.map(() => "?").join(", ");
        const digitKeys = phoneDigitKeys(phone);
        const suffixSql = digitKeys.map(() =>
            " OR RIGHT(REPLACE(COALESCE(phone_e164, phone), '+', ''), ?) = ?"
        ).join("");
        const suffixParams = digitKeys.flatMap((key) => [key.length, key]);
        const rows = await query(
            `SELECT ${columns} FROM ${table}
             WHERE organization_id = ?
               AND (
                    phone IN (${placeholders})
                    OR phone_e164 IN (${placeholders})
                    OR phone_original IN (${placeholders})
                    ${suffixSql}
               )
             LIMIT 1`,
            [orgId, ...keys, ...keys, ...keys, ...suffixParams]
        );
        return toLead(rows[0]);
    },

    async findByDomain(orgId, domain) {
        if (!domain) return null;
        const cleanDomain = String(domain).toLowerCase().trim();
        const rows = await query(
            `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND email LIKE ? LIMIT 1`,
            [orgId, `%@${cleanDomain}`]
        );
        return toLead(rows[0]);
    },

    async findByExternalId(orgId, source, externalId) {
        if (!externalId) return null;
        const rows = await query(
            `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND source = ? AND external_id = ? LIMIT 1`,
            [orgId, source, String(externalId)]
        );
        return toLead(rows[0]);
    },

    async list(orgId, filters = {}) {
        const safeLimit = Math.min(Math.max(Number(filters.limit) || 50, 1), 200);
        const safeSkip = Math.max(Number(filters.skip) || 0, 0);
        const { whereSql, params } = buildLeadWhere(orgId, filters);
        const selected = columns.split(",").map((column) => `l.${column.trim()}`).join(", ");
        const rows = await query(
            `SELECT ${selected}, u.fullName AS assigned_rep_name,
                    cb.id AS callback_id,
                    cb.due_at AS callback_due_at,
                    cb.status AS callback_status,
                    cb.sla_status AS callback_sla_status,
                    cb.notes AS callback_notes,
                    cb_u.fullName AS callback_rep_name,
                    COALESCE(ev_open.email_open_count, 0) AS email_open_count,
                    ev_open.email_opened_at AS email_opened_at
             FROM ${table} l
             LEFT JOIN users u ON u.id = COALESCE(l.assigned_rep_id, l.user_id)
             LEFT JOIN (
                 SELECT c1.id, c1.lead_id, c1.due_at, c1.status, c1.sla_status, c1.notes, c1.assigned_rep_id
                 FROM callbacks c1
                 INNER JOIN (
                     SELECT lead_id, MAX(id) AS max_id
                     FROM callbacks
                     WHERE status NOT IN ('COMPLETED', 'CANCELLED', 'CANCELED')
                     GROUP BY lead_id
                 ) c2 ON c1.id = c2.max_id
             ) cb ON cb.lead_id = l.id
             LEFT JOIN users cb_u ON cb.assigned_rep_id = cb_u.id
             LEFT JOIN (
                 SELECT lead_id,
                        COUNT(*) AS email_open_count,
                        MAX(created_at) AS email_opened_at
                 FROM lead_events
                 WHERE organization_id = ?
                   AND event_type = 'EMAIL_OPENED'
                 GROUP BY lead_id
             ) ev_open ON ev_open.lead_id = l.id
             WHERE ${whereSql}
             ORDER BY l.created_at DESC, l.priority DESC LIMIT ${safeLimit} OFFSET ${safeSkip}`,
            [Number(orgId), ...params]
        );
        const countRows = await query(`SELECT COUNT(*) AS total FROM ${table} l WHERE ${whereSql}`, params);
        return { items: rows.map(toLead), total: Number(countRows[0]?.total || 0) };
    },

    async countMatching(orgId, filters = {}) {
        const { whereSql, params } = buildLeadWhere(orgId, filters);
        const rows = await query(`SELECT COUNT(*) AS total FROM ${table} l WHERE ${whereSql}`, params);
        return Number(rows[0]?.total || 0);
    },

    async countByStatus(orgId, { sourceGroup = "all" } = {}) {
        const normalizedGroup = String(sourceGroup || "all").trim().toLowerCase();
        const isSellbirdExpr = `(
            UPPER(COALESCE(l.source, '')) = 'SELLBIRD_PROSPECTING'
            OR UPPER(COALESCE(l.source, '')) LIKE '%SELLBIRD%'
            OR LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.metadata, '$.prospecting_source')), '')) = 'sellbird_prospecting'
        )`;
        const extraWhere =
            normalizedGroup === "sellbird"
                ? `AND ${isSellbirdExpr}`
                : normalizedGroup === "ase"
                    ? `AND NOT ${isSellbirdExpr}`
                    : "";
        const rows = await query(
            `SELECT l.status, COUNT(*) AS total FROM ${table} l WHERE l.organization_id = ? ${extraWhere} GROUP BY l.status`,
            [orgId]
        );
        return Object.fromEntries(rows.map((r) => [r.status, Number(r.total)]));
    },

    async countBySource(orgId) {
        const rows = await query(
            `SELECT source, COUNT(*) AS total FROM ${table} WHERE organization_id = ? GROUP BY source`,
            [orgId]
        );
        return Object.fromEntries(rows.map((r) => [r.source, Number(r.total)]));
    },

    async countEmailOpens(orgId, { sourceGroup = "all" } = {}) {
        const targetOrgId = Number(orgId);
        const normalizedGroup = String(sourceGroup || "all").trim().toLowerCase();
        const isSellbirdExpr = `(
            UPPER(COALESCE(l.source, '')) = 'SELLBIRD_PROSPECTING'
            OR UPPER(COALESCE(l.source, '')) LIKE '%SELLBIRD%'
            OR LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.metadata, '$.prospecting_source')), '')) = 'sellbird_prospecting'
        )`;
        const eventJoin =
            normalizedGroup === "sellbird" || normalizedGroup === "ase"
                ? `INNER JOIN ${table} l ON l.id = le.lead_id AND l.organization_id = le.organization_id`
                : "";
        const extraWhere =
            normalizedGroup === "sellbird"
                ? `AND ${isSellbirdExpr}`
                : normalizedGroup === "ase"
                    ? `AND NOT ${isSellbirdExpr}`
                    : "";
        const [openedRows, sentRows] = await Promise.all([
            query(
                `SELECT COUNT(DISTINCT le.lead_id) AS opened_leads
                 FROM lead_events le
                 ${eventJoin}
                 WHERE le.organization_id = ? AND le.event_type = 'EMAIL_OPENED' ${extraWhere}`,
                [targetOrgId]
            ).catch(() => [{ opened_leads: 0 }]),
            query(
                `SELECT COUNT(*) AS sent_leads
                 FROM ${table} l
                 WHERE l.organization_id = ?
                   ${extraWhere}
                   AND (
                       COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(l.attempt_counters, '$.email')) AS UNSIGNED), 0) > 0
                       OR JSON_EXTRACT(l.metadata, '$.outreach_email.sent_at') IS NOT NULL
                   )`,
                [targetOrgId]
            ).catch(() => [{ sent_leads: 0 }]),
        ]);
        const openedLeads = Number(openedRows[0]?.opened_leads || 0);
        const sentLeads = Math.max(Number(sentRows[0]?.sent_leads || 0), openedLeads);
        const openRate = sentLeads > 0 ? Math.min(100, Math.round((openedLeads / sentLeads) * 1000) / 10) : 0;
        return { openedLeads, sentLeads, openRate };
    },

    async getEmailPerformance(orgId, days = 7, { sourceGroup = "all" } = {}) {
        const targetOrgId = Number(orgId);
        const rangeDays = [7, 30, 90].includes(Number(days)) ? Number(days) : 7;
        const normalizedGroup = String(sourceGroup || "all").trim().toLowerCase();

        const isSellbirdExpr = `(
            UPPER(COALESCE(l.source, '')) = 'SELLBIRD_PROSPECTING'
            OR UPPER(COALESCE(l.source, '')) LIKE '%SELLBIRD%'
            OR LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.metadata, '$.prospecting_source')), '')) = 'sellbird_prospecting'
        )`;

        const eventSourceJoin =
            normalizedGroup === "sellbird" || normalizedGroup === "ase"
                ? `INNER JOIN ${table} l ON l.id = le.lead_id AND l.organization_id = le.organization_id`
                : "";
        const eventSourceWhere =
            normalizedGroup === "sellbird"
                ? `AND ${isSellbirdExpr}`
                : normalizedGroup === "ase"
                    ? `AND NOT ${isSellbirdExpr}`
                    : "";
        const leadSourceWhere =
            normalizedGroup === "sellbird"
                ? `AND ${isSellbirdExpr}`
                : normalizedGroup === "ase"
                    ? `AND NOT ${isSellbirdExpr}`
                    : "";

        const sentCond = `(
            (le.channel = 'EMAIL' AND le.event_type = 'FOLLOW_UP_SENT' AND le.status = 'COMPLETED')
            OR (le.channel = 'EMAIL' AND le.event_type = 'AI_RESPONSE_SENT' AND le.status = 'SENT')
            OR (le.channel = 'EMAIL' AND le.event_type = 'ActionCompleted' AND le.status = 'SUCCEEDED')
        )`;
        const failedCond = `(
            le.channel = 'EMAIL' AND le.event_type IN ('AI_RESPONSE_FAILED', 'ActionFailed')
        )`;
        const openedCond = `(le.event_type = 'EMAIL_OPENED')`;

        const [totalsRows, dailyRows, monthlyRows, leadCountRows] = await Promise.all([
            query(
                `SELECT
                    SUM(CASE WHEN ${sentCond} THEN 1 ELSE 0 END) AS total_sent,
                    SUM(CASE WHEN ${failedCond} THEN 1 ELSE 0 END) AS total_failed,
                    SUM(CASE WHEN ${openedCond} THEN 1 ELSE 0 END) AS total_opened,
                    COUNT(DISTINCT CASE WHEN ${openedCond} THEN le.lead_id ELSE NULL END) AS opened_leads
                 FROM lead_events le
                 ${eventSourceJoin}
                 WHERE le.organization_id = ?
                 ${eventSourceWhere}`,
                [targetOrgId]
            ).catch(() => [{ total_sent: 0, total_failed: 0, total_opened: 0, opened_leads: 0 }]),
            query(
                `SELECT
                    DATE(le.created_at) AS day_key,
                    SUM(CASE WHEN ${sentCond} THEN 1 ELSE 0 END) AS sent,
                    SUM(CASE WHEN ${openedCond} THEN 1 ELSE 0 END) AS opened
                 FROM lead_events le
                 ${eventSourceJoin}
                 WHERE le.organization_id = ?
                   AND le.created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
                   AND (${sentCond} OR ${openedCond})
                   ${eventSourceWhere}
                 GROUP BY DATE(le.created_at)
                 ORDER BY day_key ASC`,
                [targetOrgId, rangeDays - 1]
            ).catch(() => []),
            query(
                `SELECT
                    DATE_FORMAT(le.created_at, '%Y-%m') AS month_key,
                    SUM(CASE WHEN ${sentCond} THEN 1 ELSE 0 END) AS emails,
                    SUM(CASE WHEN ${openedCond} THEN 1 ELSE 0 END) AS opened
                 FROM lead_events le
                 ${eventSourceJoin}
                 WHERE le.organization_id = ?
                   AND le.created_at >= DATE_SUB(CURDATE(), INTERVAL 11 MONTH)
                   AND (${sentCond} OR ${openedCond})
                   ${eventSourceWhere}
                 GROUP BY DATE_FORMAT(le.created_at, '%Y-%m')
                 ORDER BY month_key ASC`,
                [targetOrgId]
            ).catch(() => []),
            query(
                `SELECT COUNT(*) AS total_leads
                 FROM ${table} l
                 WHERE l.organization_id = ?
                 ${leadSourceWhere}`,
                [targetOrgId]
            ).catch(() => [{ total_leads: 0 }]),
        ]);

        const totalSent = Number(totalsRows[0]?.total_sent || 0);
        const totalFailed = Number(totalsRows[0]?.total_failed || 0);
        const opened = Number(totalsRows[0]?.opened_leads || 0);
        const totalOpens = Number(totalsRows[0]?.total_opened || 0);
        const delivered = Math.max(totalSent - totalFailed, opened);
        const unopened = Math.max(delivered - opened, 0);
        const openRate = delivered > 0 ? Math.min(100, Math.round((opened / delivered) * 1000) / 10) : 0;
        const totalLeads = Number(leadCountRows[0]?.total_leads || 0);

        const formatLocalDateKey = (date) => {
            const y = date.getFullYear();
            const m = String(date.getMonth() + 1).padStart(2, "0");
            const day = String(date.getDate()).padStart(2, "0");
            return `${y}-${m}-${day}`;
        };

        const dailyMap = new Map();
        for (const row of dailyRows) {
            const key = row.day_key instanceof Date
                ? formatLocalDateKey(row.day_key)
                : String(row.day_key).slice(0, 10);
            dailyMap.set(key, {
                sent: Number(row.sent || 0),
                opened: Number(row.opened || 0),
            });
        }

        const performanceData = [];
        const now = new Date();
        for (let i = rangeDays - 1; i >= 0; i--) {
            const d = new Date(now);
            d.setHours(0, 0, 0, 0);
            d.setDate(d.getDate() - i);
            const key = formatLocalDateKey(d);
            const label = rangeDays <= 7
                ? d.toLocaleDateString("en-US", { weekday: "short" })
                : d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
            const bucket = dailyMap.get(key) || { sent: 0, opened: 0 };
            performanceData.push({ day: label, date: key, sent: bucket.sent, opened: bucket.opened });
        }

        const monthlyMap = new Map();
        for (const row of monthlyRows) {
            monthlyMap.set(String(row.month_key), {
                emails: Number(row.emails || 0),
                opened: Number(row.opened || 0),
            });
        }

        const monthlyData = [];
        for (let i = 5; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
            const label = d.toLocaleDateString("en-US", { month: "short" });
            const bucket = monthlyMap.get(key) || { emails: 0, opened: 0 };
            monthlyData.push({ month: label, emails: bucket.emails, opened: bucket.opened });
        }

        return {
            total: totalSent,
            delivered,
            failed: totalFailed,
            opened,
            totalOpens,
            unopened,
            openRate,
            totalLeads,
            days: rangeDays,
            performanceData,
            monthlyData,
        };
    },

    async findDueForAction(limit = 20, now = new Date()) {
        const take = Number(limit) || 20;
        const rows = await query(
            `SELECT ${columns} FROM ${table}
             WHERE next_action_time IS NOT NULL
               AND next_action_time <= ?
               AND do_not_contact = 0
               AND status NOT IN ('CLOSED_WON', 'CLOSED_LOST', 'CLOSED_UNQUALIFIED', 'SUPPRESSED_DNC', 'ATTEMPTED', 'WARM_TRANSFER', 'HANDED_OFF', 'CALLBACK_SCHEDULED')
               AND next_action IN ('EMAIL', 'CALL', 'WAIT')
               AND NOT (
                   next_action = 'EMAIL'
                   AND EXISTS (
                       SELECT 1 FROM follow_up_enrollments fe
                       WHERE fe.lead_id = ${table}.id
                         AND fe.organization_id = ${table}.organization_id
                         AND fe.status IN ('active', 'ACTIVE')
                   )
               )
             ORDER BY priority DESC, next_action_time ASC
             LIMIT ?`,
            [now, Math.max(take * 3, 20)]
        );
        return rows.map(toLead).filter((lead) => !lead?.metadata?.outreach_hold?.held).slice(0, take);
    },

    async findUnscheduledNew(limit = 10) {
        const rows = await query(
            `SELECT ${columns} FROM ${table}
             WHERE (status = 'NEW' OR (status = 'QUEUED' AND next_action_time IS NULL))
               AND do_not_contact = 0
               AND (next_action IS NULL OR next_action <> 'CADENCE')
               AND status NOT IN ('CLOSED_WON', 'CLOSED_LOST', 'CLOSED_UNQUALIFIED', 'SUPPRESSED_DNC', 'ATTEMPTED')
             ORDER BY priority DESC, created_at ASC
             LIMIT ?`,
            [Number(limit) || 10]
        );
        return rows.map(toLead);
    },

    async findIllegalLifecycle(limit = 20) {
        const rows = await query(
            `SELECT ${columns} FROM ${table}
             WHERE do_not_contact = 0
               AND status NOT IN ('CLOSED_WON', 'CLOSED_LOST', 'CLOSED_UNQUALIFIED', 'SUPPRESSED_DNC')
               AND (status = 'ATTEMPTED' OR next_action = 'ATTEMPTED'
                    OR (next_action IS NOT NULL AND next_action NOT IN ('EMAIL', 'CALL', 'WAIT', 'REP_CALLBACK', 'CADENCE')))
             ORDER BY updated_at ASC
             LIMIT ?`,
            [Number(limit) || 20]
        );
        return rows.map(toLead);
    },

    async findQuietForClose({ quietBefore, limit = 20 } = {}) {
        const cutoff = quietBefore instanceof Date ? quietBefore : new Date(quietBefore || Date.now());
        const rows = await query(
            `SELECT ${columns} FROM ${table}
             WHERE do_not_contact = 0
               AND status NOT IN (
                    'CLOSED_WON', 'CLOSED_LOST', 'CLOSED_UNQUALIFIED', 'SUPPRESSED_DNC',
                    'INTERESTED', 'CALLBACK_SCHEDULED', 'WARM_TRANSFER', 'HANDED_OFF'
               )
               AND (next_action IS NULL OR next_action NOT IN ('REP_CALLBACK', 'CADENCE'))
               AND (
                    (last_contacted_at IS NOT NULL AND last_contacted_at <= ?)
                    OR (last_contacted_at IS NULL AND created_at <= ?)
               )
             ORDER BY COALESCE(last_contacted_at, created_at) ASC
             LIMIT ?`,
            [cutoff, cutoff, Number(limit) || 20]
        );
        return rows.map(toLead);
    },

    async create(data) {
        const orgId = Number(data.organization_id || data.organizationId || 1);
        const resolvedName = data.name || [data.first_name, data.last_name].filter(Boolean).join(" ").trim() || null;
        const result = await execute(
            `INSERT INTO ${table} (
                organization_id, user_id, name, first_name, last_name, email,
                company, phone, phone_e164, phone_original, phone_country, phone_calling_code, phone_validation,
                whatsapp_number, tags, source, external_id,
                segment_attributes, priority, status, email_consent, voice_consent,
                whatsapp_consent, assigned_rep_id, next_action, next_action_time,
                last_contacted_at, attempt_counters, callback_due, disposition,
                do_not_contact, health, metadata, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                orgId,
                data.userId ?? data.user_id ?? null,
                resolvedName,
                data.first_name ?? null,
                data.last_name ?? null,
                String(data.email).toLowerCase().trim(),
                data.company ?? null,
                data.phone ?? null,
                data.phone_e164 ?? data.phone ?? null,
                data.phone_original ?? null,
                data.phone_country ?? null,
                data.phone_calling_code ?? null,
                data.phone_validation ?? null,
                data.whatsapp_number ?? null,
                serialize("tags", data.tags || []),
                data.source || "API",
                data.external_id ?? data.externalId ?? null,
                serialize("segment_attributes", data.segment_attributes || {}),
                Number(data.priority ?? 50),
                data.status || "NEW",
                serialize("email_consent", data.email_consent || null),
                serialize("voice_consent", data.voice_consent || null),
                serialize("whatsapp_consent", data.whatsapp_consent || null),
                data.assigned_rep_id
                    ? Number(data.assigned_rep_id)
                    : (data.userId ?? data.user_id ?? null),
                data.next_action ?? null,
                data.next_action_time ?? null,
                data.last_contacted_at ?? null,
                serialize("attempt_counters", data.attempt_counters || { email: 0, voice: 0, total: 0 }),
                data.callback_due ?? null,
                data.disposition ?? null,
                data.do_not_contact ? 1 : 0,
                data.health || "GREEN",
                serialize("metadata", data.metadata || {}),
                data.created_at ? new Date(data.created_at) : new Date(),
            ]
        );
        return this.findById(result.insertId, orgId);
    },

    async updateById(id, fields, orgId = null) {
        const entries = Object.entries(fields).filter(
            ([key, value]) => UPDATABLE.has(key) && value !== undefined
        );
        if (entries.length === 0) return this.findById(id, orgId);

        const sets = entries.map(([key]) => `${key} = ?`).join(", ");
        const values = entries.map(([key, value]) => serialize(key, value));

        let sql = `UPDATE ${table} SET ${sets} WHERE id = ?`;
        const params = [...values, id];
        if (orgId) {
            sql += ` AND organization_id = ?`;
            params.push(orgId);
        }
        await execute(sql, params);
        const updated = await this.findById(id, orgId);
        const nextStatus = String(updated?.status || "").toUpperCase();
        const isDncFieldTouched = fields.do_not_contact !== undefined || fields.status !== undefined;
        const isDncUpdate = isDncFieldTouched && (
            Boolean(updated?.do_not_contact)
            || nextStatus === "SUPPRESSED_DNC"
            || nextStatus === "DNC"
        );
        if (updated && isDncUpdate) {
            const targetOrgId = Number(orgId || updated.organization_id || 1);
            const taskRows = await query(
                `SELECT id FROM follow_up_tasks
                 WHERE lead_id = ? AND organization_id = ? AND status IN ('SCHEDULED', 'PROCESSING') AND sent_at IS NULL`,
                [Number(id), targetOrgId]
            ).catch(() => []);
            await execute(
                `UPDATE follow_up_tasks
                 SET status = 'CANCELLED', last_error = 'Lead marked DNC'
                 WHERE lead_id = ? AND organization_id = ? AND status IN ('SCHEDULED', 'PROCESSING') AND sent_at IS NULL`,
                [Number(id), targetOrgId]
            ).catch(() => {});
            await execute(
                `UPDATE follow_up_enrollments
                 SET status = 'stopped_do_not_contact', paused_reason = 'Lead marked DNC', completed_at = COALESCE(completed_at, NOW())
                 WHERE lead_id = ? AND organization_id = ?
                   AND status NOT IN ('completed', 'stopped_meeting_booked', 'stopped_handoff', 'stopped_unsubscribed', 'stopped_do_not_contact', 'stopped')`,
                [Number(id), targetOrgId]
            ).catch(() => {});
            if (taskRows.length > 0) {
                await removeFollowUpTaskJobs(targetOrgId, taskRows.map((r) => Number(r.id))).catch(() => 0);
            }
        }
        return updated;
    },

    async deleteById(id, orgId = null) {
        let sql = `DELETE FROM ${table} WHERE id = ?`;
        const params = [id];
        if (orgId) {
            sql += ` AND organization_id = ?`;
            params.push(orgId);
        }
        const result = await execute(sql, params);
        return result.affectedRows > 0;
    },
};
