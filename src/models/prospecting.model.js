import { execute, query } from "../config/db.js";
import { decryptSecret, encryptSecret } from "../services/email/secretCipher.js";
import { mapRow } from "./mapRow.js";

function parseJson(value, fallback) {
    if (value == null || value === "") return fallback;
    if (typeof value === "object") return value;
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function serializeJson(value, fallback = null) {
    if (value === undefined || value === null) return fallback === null ? null : JSON.stringify(fallback);
    if (typeof value === "string") return value;
    return JSON.stringify(value);
}

function toMysqlDatetime(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 19).replace("T", " ");
}

function maskValue(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    if (text.length <= 8) return "********";
    return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

function normalizeDomain(value) {
    if (!value) return null;
    const raw = String(value).trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0].split(":")[0];
    const clean = raw.startsWith("www.") ? raw.slice(4) : raw;
    return clean || null;
}

function mapProfile(row) {
    const m = mapRow(row);
    if (!m) return null;
    m.onboarding_completed = Boolean(row.onboarding_completed);
    m.company_info = parseJson(row.company_info, {});
    m.icp_config = parseJson(row.icp_config, {});
    m.signals_contact_config = parseJson(row.signals_contact_config, {});
    m.outreach_config = parseJson(row.outreach_config, {});
    return m;
}

function mapCampaign(row) {
    const m = mapRow(row);
    if (!m) return null;
    m.dry_run = Boolean(row.dry_run);
    m.auto_import = Boolean(row.auto_import);
    m.discovery_providers = parseJson(row.discovery_providers, []);
    m.icp_snapshot = parseJson(row.icp_snapshot, {});
    m.signals_snapshot = parseJson(row.signals_snapshot, {});
    m.outreach_snapshot = parseJson(row.outreach_snapshot, {});
    m.stats = parseJson(row.stats, {});
    return m;
}

function mapCompany(row) {
    const m = mapRow(row);
    if (!m) return null;
    m.discovery_evidence = parseJson(row.discovery_evidence, {});
    m.profile_data = parseJson(row.profile_data, {});
    return m;
}

function mapSignal(row) {
    const m = mapRow(row);
    if (!m) return null;
    m.confidence = Number(row.confidence || 0);
    m.metadata = parseJson(row.metadata, {});
    return m;
}

function mapContact(row) {
    const m = mapRow(row);
    if (!m) return null;
    m.confidence = Number(row.confidence || 0);
    m.metadata = parseJson(row.metadata, {});
    return m;
}

function mapQualification(row) {
    const m = mapRow(row);
    if (!m) return null;
    m.score = Number(row.score || 0);
    m.threshold_used = Number(row.threshold_used || 60);
    m.factor_scores = parseJson(row.factor_scores, {});
    m.evidence = parseJson(row.evidence, []);
    m.missing_info = parseJson(row.missing_info, []);
    return m;
}

function mapJob(row) {
    const m = mapRow(row);
    if (!m) return null;
    m.cursor_state = parseJson(row.cursor_state, {});
    m.result_summary = parseJson(row.result_summary, {});
    return m;
}

function mapImportLog(row) {
    const m = mapRow(row);
    if (!m) return null;
    m.payload_snapshot = parseJson(row.payload_snapshot, {});
    m.response_snapshot = parseJson(row.response_snapshot, {});
    return m;
}

function mapProviderConfig(row, includeSecrets = false) {
    const m = mapRow(row);
    if (!m) return null;
    m.enabled = Boolean(row.enabled);
    m.settings = parseJson(row.settings, {});
    const decrypted = row.secrets_encrypted ? parseJson(decryptSecret(row.secrets_encrypted), {}) : {};
    m.configured_secret_keys = Object.keys(decrypted).filter((k) => Boolean(decrypted[k]));
    m.masked_secrets = Object.fromEntries(
        Object.entries(decrypted).map(([k, v]) => [k, maskValue(v)])
    );
    if (includeSecrets) {
        m.secrets = decrypted;
    }
    delete m.secrets_encrypted;
    return m;
}

export const ProspectingProfile = {
    async findByOrg(orgId) {
        const rows = await query(
            "SELECT * FROM prospecting_profiles WHERE organization_id = ? LIMIT 1",
            [Number(orgId)]
        );
        return mapProfile(rows[0]);
    },

    async upsert(orgId, userId, data = {}) {
        const existing = await this.findByOrg(orgId);
        if (!existing) {
            const res = await execute(
                `INSERT INTO prospecting_profiles
                 (organization_id, user_id, onboarding_completed, onboarding_step, company_info, icp_config, signals_contact_config, outreach_config)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    Number(orgId),
                    userId ? Number(userId) : null,
                    data.onboarding_completed ? 1 : 0,
                    Number(data.onboarding_step || 1),
                    serializeJson(data.company_info, {}),
                    serializeJson(data.icp_config, {}),
                    serializeJson(data.signals_contact_config, {}),
                    serializeJson(data.outreach_config, {}),
                ]
            );
            const rows = await query("SELECT * FROM prospecting_profiles WHERE id = ? LIMIT 1", [res.insertId]);
            return mapProfile(rows[0]);
        }

        const nextStep = data.onboarding_step !== undefined ? Number(data.onboarding_step) : existing.onboarding_step;
        const nextCompleted = data.onboarding_completed !== undefined
            ? (data.onboarding_completed ? 1 : 0)
            : (existing.onboarding_completed ? 1 : 0);
        await execute(
            `UPDATE prospecting_profiles
             SET user_id = COALESCE(?, user_id),
                 onboarding_completed = ?,
                 onboarding_step = ?,
                 company_info = ?,
                 icp_config = ?,
                 signals_contact_config = ?,
                 outreach_config = ?
             WHERE organization_id = ?`,
            [
                userId ? Number(userId) : null,
                nextCompleted,
                nextStep,
                serializeJson(data.company_info !== undefined ? data.company_info : existing.company_info, {}),
                serializeJson(data.icp_config !== undefined ? data.icp_config : existing.icp_config, {}),
                serializeJson(data.signals_contact_config !== undefined ? data.signals_contact_config : existing.signals_contact_config, {}),
                serializeJson(data.outreach_config !== undefined ? data.outreach_config : existing.outreach_config, {}),
                Number(orgId),
            ]
        );
        return this.findByOrg(orgId);
    },
};

export const ProspectingCampaign = {
    async create(orgId, userId, data = {}) {
        const res = await execute(
            `INSERT INTO prospecting_campaigns
             (organization_id, user_id, profile_id, name, status, dry_run, target_count, min_qualification_score, auto_import, discovery_providers, icp_snapshot, signals_snapshot, outreach_snapshot, stats)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                Number(orgId),
                userId ? Number(userId) : null,
                data.profile_id ? Number(data.profile_id) : null,
                String(data.name || "Prospecting Campaign").slice(0, 255),
                String(data.status || "DRAFT").toUpperCase(),
                data.dry_run === false ? 0 : 1,
                Math.max(1, Math.min(Number(data.target_count || 10), 500)),
                Math.max(0, Math.min(Number(data.min_qualification_score ?? 60), 100)),
                data.auto_import ? 1 : 0,
                serializeJson(data.discovery_providers, ["osm"]),
                serializeJson(data.icp_snapshot, {}),
                serializeJson(data.signals_snapshot, {}),
                serializeJson(data.outreach_snapshot, {}),
                serializeJson(data.stats, {}),
            ]
        );
        return this.findById(res.insertId, orgId);
    },

    async findById(id, orgId) {
        const rows = await query(
            "SELECT * FROM prospecting_campaigns WHERE id = ? AND organization_id = ? LIMIT 1",
            [Number(id), Number(orgId)]
        );
        return mapCampaign(rows[0]);
    },

    async findActiveByName(orgId, name) {
        const rows = await query(
            `SELECT * FROM prospecting_campaigns
             WHERE organization_id = ? AND LOWER(name) = LOWER(?) AND status IN ('DRAFT', 'RUNNING', 'PAUSED')
             LIMIT 1`,
            [Number(orgId), String(name || "").trim()]
        );
        return mapCampaign(rows[0]);
    },

    async list(orgId, { status = "", limit = 50, skip = 0 } = {}) {
        const where = ["organization_id = ?"];
        const params = [Number(orgId)];
        if (status) {
            where.push("status = ?");
            params.push(String(status).toUpperCase());
        }
        const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
        const safeSkip = Math.max(Number(skip) || 0, 0);
        const rows = await query(
            `SELECT * FROM prospecting_campaigns WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ${safeLimit} OFFSET ${safeSkip}`,
            params
        );
        return rows.map(mapCampaign);
    },

    async updateById(id, orgId, updates = {}) {
        const fields = [];
        const params = [];
        const allowed = [
            "name", "status", "dry_run", "target_count", "min_qualification_score",
            "auto_import", "discovery_providers", "stats", "last_error",
            "started_at", "paused_at", "completed_at",
        ];
        const jsonCols = new Set(["discovery_providers", "stats"]);
        for (const key of allowed) {
            if (updates[key] === undefined) continue;
            fields.push(`${key} = ?`);
            if (jsonCols.has(key)) {
                params.push(serializeJson(updates[key]));
            } else if (key === "dry_run" || key === "auto_import") {
                params.push(updates[key] ? 1 : 0);
            } else {
                params.push(updates[key]);
            }
        }
        if (!fields.length) return this.findById(id, orgId);
        params.push(Number(id), Number(orgId));
        await execute(
            `UPDATE prospecting_campaigns SET ${fields.join(", ")} WHERE id = ? AND organization_id = ?`,
            params
        );
        return this.findById(id, orgId);
    },
};

export const DiscoveredCompany = {
    async upsert(orgId, campaignId, data = {}) {
        const domain = normalizeDomain(data.domain || data.website);
        const externalId = data.external_id ? String(data.external_id).trim().slice(0, 255) : null;
        let existing = null;
        if (domain) {
            const rows = await query(
                "SELECT * FROM discovered_companies WHERE organization_id = ? AND domain = ? LIMIT 1",
                [Number(orgId), domain]
            );
            existing = mapCompany(rows[0]);
        }
        if (!existing && externalId) {
            const rows = await query(
                "SELECT * FROM discovered_companies WHERE organization_id = ? AND external_id = ? LIMIT 1",
                [Number(orgId), externalId]
            );
            existing = mapCompany(rows[0]);
        }

        if (existing) {
            const mergedEvidence = { ...(existing.discovery_evidence || {}), ...(data.discovery_evidence || {}) };
            const mergedProfile = { ...(existing.profile_data || {}), ...(data.profile_data || {}) };
            await execute(
                `UPDATE discovered_companies
                 SET campaign_id = COALESCE(campaign_id, ?),
                     name = COALESCE(NULLIF(?, ''), name),
                     domain = COALESCE(domain, ?),
                     website = COALESCE(NULLIF(?, ''), website),
                     industry = COALESCE(NULLIF(?, ''), industry),
                     country = COALESCE(NULLIF(?, ''), country),
                     city = COALESCE(NULLIF(?, ''), city),
                     region = COALESCE(NULLIF(?, ''), region),
                     company_size = COALESCE(NULLIF(?, ''), company_size),
                     company_type = COALESCE(NULLIF(?, ''), company_type),
                     phone = COALESCE(NULLIF(?, ''), phone),
                     source_url = COALESCE(NULLIF(?, ''), source_url),
                     discovery_evidence = ?,
                     profile_status = COALESCE(NULLIF(?, ''), profile_status),
                     profile_data = ?,
                     profiled_at = COALESCE(?, profiled_at)
                 WHERE id = ? AND organization_id = ?`,
                [
                    campaignId ? Number(campaignId) : null,
                    String(data.name || ""),
                    domain,
                    String(data.website || ""),
                    String(data.industry || ""),
                    String(data.country || ""),
                    String(data.city || ""),
                    String(data.region || ""),
                    String(data.company_size || ""),
                    String(data.company_type || ""),
                    String(data.phone || ""),
                    String(data.source_url || ""),
                    serializeJson(mergedEvidence, {}),
                    String(data.profile_status || ""),
                    serializeJson(mergedProfile, {}),
                    data.profiled_at || null,
                    existing.id,
                    Number(orgId),
                ]
            );
            const updated = await this.findById(existing.id, orgId);
            return { record: updated, created: false };
        }

        const res = await execute(
            `INSERT INTO discovered_companies
             (organization_id, campaign_id, name, domain, website, industry, country, city, region, company_size, company_type, phone, source, source_url, external_id, discovery_evidence, profile_status, profile_data, profiled_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                Number(orgId),
                campaignId ? Number(campaignId) : null,
                String(data.name || domain || "Unknown").slice(0, 255),
                domain,
                data.website ? String(data.website).slice(0, 512) : null,
                data.industry ? String(data.industry).slice(0, 128) : null,
                data.country ? String(data.country).slice(0, 128) : null,
                data.city ? String(data.city).slice(0, 128) : null,
                data.region ? String(data.region).slice(0, 128) : null,
                data.company_size ? String(data.company_size).slice(0, 64) : null,
                data.company_type ? String(data.company_type).slice(0, 32) : null,
                data.phone ? String(data.phone).slice(0, 64) : null,
                String(data.source || "unknown").slice(0, 64),
                data.source_url ? String(data.source_url).slice(0, 512) : null,
                externalId,
                serializeJson(data.discovery_evidence, {}),
                String(data.profile_status || "PENDING").toUpperCase(),
                serializeJson(data.profile_data, {}),
                data.profiled_at || null,
            ]
        );
        const created = await this.findById(res.insertId, orgId);
        return { record: created, created: true };
    },

    async findById(id, orgId) {
        const rows = await query(
            "SELECT * FROM discovered_companies WHERE id = ? AND organization_id = ? LIMIT 1",
            [Number(id), Number(orgId)]
        );
        return mapCompany(rows[0]);
    },

    async list(orgId, { campaignId = null, profileStatus = "", q = "", limit = 50, skip = 0 } = {}) {
        const where = ["organization_id = ?"];
        const params = [Number(orgId)];
        if (campaignId) {
            where.push("campaign_id = ?");
            params.push(Number(campaignId));
        }
        if (profileStatus) {
            where.push("profile_status = ?");
            params.push(String(profileStatus).toUpperCase());
        }
        if (q) {
            const like = `%${String(q).trim()}%`;
            where.push("(name LIKE ? OR domain LIKE ? OR industry LIKE ? OR city LIKE ?)");
            params.push(like, like, like, like);
        }
        const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
        const safeSkip = Math.max(Number(skip) || 0, 0);
        const rows = await query(
            `SELECT * FROM discovered_companies WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ${safeLimit} OFFSET ${safeSkip}`,
            params
        );
        const countRows = await query(
            `SELECT COUNT(*) AS total FROM discovered_companies WHERE ${where.join(" AND ")}`,
            params
        );
        return { items: rows.map(mapCompany), total: Number(countRows[0]?.total || 0) };
    },
};

export const CompanySignal = {
    async createMany(orgId, campaignId, companyId, signals = []) {
        const inserted = [];
        for (const sig of signals) {
            const res = await execute(
                `INSERT INTO company_signals
                 (organization_id, campaign_id, company_id, signal_type, signal_code, title, evidence, source_url, observed_at, confidence, verification_status, metadata)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    Number(orgId),
                    campaignId ? Number(campaignId) : null,
                    Number(companyId),
                    String(sig.signal_type || "general").slice(0, 64),
                    String(sig.signal_code || sig.signal_type || "SIGNAL").slice(0, 64),
                    String(sig.title || sig.signal_type || "Signal").slice(0, 255),
                    String(sig.evidence || ""),
                    sig.source_url ? String(sig.source_url).slice(0, 512) : null,
                    sig.observed_at ? new Date(sig.observed_at) : new Date(),
                    Number(sig.confidence ?? 0.5),
                    String(sig.verification_status || "OBSERVED").toUpperCase(),
                    serializeJson(sig.metadata, {}),
                ]
            );
            inserted.push(res.insertId);
        }
        return inserted;
    },

    async list(orgId, { campaignId = null, companyId = null, signalType = "", limit = 100, skip = 0 } = {}) {
        const where = ["s.organization_id = ?"];
        const params = [Number(orgId)];
        if (campaignId) {
            where.push("s.campaign_id = ?");
            params.push(Number(campaignId));
        }
        if (companyId) {
            where.push("s.company_id = ?");
            params.push(Number(companyId));
        }
        if (signalType) {
            where.push("s.signal_type = ?");
            params.push(String(signalType));
        }
        const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
        const safeSkip = Math.max(Number(skip) || 0, 0);
        const rows = await query(
            `SELECT s.*, c.name AS company_name, c.domain AS company_domain
             FROM company_signals s
             LEFT JOIN discovered_companies c ON c.id = s.company_id
             WHERE ${where.join(" AND ")}
             ORDER BY s.observed_at DESC, s.id DESC
             LIMIT ${safeLimit} OFFSET ${safeSkip}`,
            params
        );
        return rows.map(mapSignal);
    },
};

export const DiscoveredContact = {
    async upsert(orgId, campaignId, companyId, data = {}) {
        const email = data.email ? String(data.email).trim().toLowerCase() : null;
        let existing = null;
        if (email) {
            const rows = await query(
                "SELECT * FROM discovered_contacts WHERE organization_id = ? AND company_id = ? AND email = ? LIMIT 1",
                [Number(orgId), Number(companyId), email]
            );
            existing = mapContact(rows[0]);
        } else if (data.full_name) {
            const rows = await query(
                "SELECT * FROM discovered_contacts WHERE organization_id = ? AND company_id = ? AND LOWER(full_name) = LOWER(?) LIMIT 1",
                [Number(orgId), Number(companyId), String(data.full_name).trim()]
            );
            existing = mapContact(rows[0]);
        }

        if (existing) {
            await execute(
                `UPDATE discovered_contacts
                 SET first_name = COALESCE(NULLIF(?, ''), first_name),
                     last_name = COALESCE(NULLIF(?, ''), last_name),
                     full_name = COALESCE(NULLIF(?, ''), full_name),
                     job_title = COALESCE(NULLIF(?, ''), job_title),
                     seniority = COALESCE(NULLIF(?, ''), seniority),
                     department = COALESCE(NULLIF(?, ''), department),
                     profile_url = COALESCE(NULLIF(?, ''), profile_url),
                     source_url = COALESCE(NULLIF(?, ''), source_url),
                     confidence = GREATEST(confidence, ?),
                     email = COALESCE(email, ?),
                     email_pattern = COALESCE(NULLIF(?, ''), email_pattern),
                     email_verification_status = ?,
                     email_verified_at = COALESCE(?, email_verified_at),
                     phone = COALESCE(NULLIF(?, ''), phone),
                     phone_status = COALESCE(NULLIF(?, ''), phone_status),
                     phone_country = COALESCE(NULLIF(?, ''), phone_country),
                     metadata = ?
                 WHERE id = ? AND organization_id = ?`,
                [
                    String(data.first_name || ""),
                    String(data.last_name || ""),
                    String(data.full_name || ""),
                    String(data.job_title || ""),
                    String(data.seniority || ""),
                    String(data.department || ""),
                    String(data.profile_url || ""),
                    String(data.source_url || ""),
                    Number(data.confidence ?? 0.5),
                    email,
                    String(data.email_pattern || ""),
                    String(data.email_verification_status || existing.email_verification_status || "unknown").toLowerCase(),
                    toMysqlDatetime(data.email_verified_at),
                    String(data.phone || ""),
                    String(data.phone_status || ""),
                    String(data.phone_country || ""),
                    serializeJson({ ...(existing.metadata || {}), ...(data.metadata || {}) }, {}),
                    existing.id,
                    Number(orgId),
                ]
            );
            const rows = await query("SELECT * FROM discovered_contacts WHERE id = ? LIMIT 1", [existing.id]);
            return mapContact(rows[0]);
        }

        const fullName = String(data.full_name || [data.first_name, data.last_name].filter(Boolean).join(" ")).trim() || null;
        const res = await execute(
            `INSERT INTO discovered_contacts
             (organization_id, campaign_id, company_id, first_name, last_name, full_name, job_title, seniority, department, profile_url, source, source_url, confidence, email, email_pattern, email_verification_status, email_verified_at, phone, phone_status, phone_country, consent_basis, metadata)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                Number(orgId),
                campaignId ? Number(campaignId) : null,
                Number(companyId),
                data.first_name ? String(data.first_name).slice(0, 128) : null,
                data.last_name ? String(data.last_name).slice(0, 128) : null,
                fullName ? fullName.slice(0, 255) : null,
                data.job_title ? String(data.job_title).slice(0, 255) : null,
                data.seniority ? String(data.seniority).slice(0, 64) : null,
                data.department ? String(data.department).slice(0, 128) : null,
                data.profile_url ? String(data.profile_url).slice(0, 512) : null,
                String(data.source || "website").slice(0, 64),
                data.source_url ? String(data.source_url).slice(0, 512) : null,
                Number(data.confidence ?? 0.5),
                email,
                data.email_pattern ? String(data.email_pattern).slice(0, 64) : null,
                String(data.email_verification_status || "unknown").toLowerCase(),
                toMysqlDatetime(data.email_verified_at),
                data.phone ? String(data.phone).slice(0, 64) : null,
                data.phone_status ? String(data.phone_status).slice(0, 32) : null,
                data.phone_country ? String(data.phone_country).slice(0, 8) : null,
                String(data.consent_basis || "UNKNOWN").toUpperCase(),
                serializeJson(data.metadata, {}),
            ]
        );
        const rows = await query("SELECT * FROM discovered_contacts WHERE id = ? LIMIT 1", [res.insertId]);
        return mapContact(rows[0]);
    },

    async list(orgId, { campaignId = null, companyId = null, verificationStatus = "", limit = 100, skip = 0 } = {}) {
        const where = ["dc.organization_id = ?"];
        const params = [Number(orgId)];
        if (campaignId) {
            where.push("dc.campaign_id = ?");
            params.push(Number(campaignId));
        }
        if (companyId) {
            where.push("dc.company_id = ?");
            params.push(Number(companyId));
        }
        if (verificationStatus) {
            where.push("dc.email_verification_status = ?");
            params.push(String(verificationStatus).toLowerCase());
        }
        const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
        const safeSkip = Math.max(Number(skip) || 0, 0);
        const rows = await query(
            `SELECT dc.*, c.name AS company_name, c.domain AS company_domain, c.website AS company_website
             FROM discovered_contacts dc
             LEFT JOIN discovered_companies c ON c.id = dc.company_id
             WHERE ${where.join(" AND ")}
             ORDER BY dc.created_at DESC
             LIMIT ${safeLimit} OFFSET ${safeSkip}`,
            params
        );
        return rows.map(mapContact);
    },
};

export const ProspectQualification = {
    async upsert(orgId, data = {}) {
        const companyId = Number(data.company_id);
        const contactId = data.contact_id ? Number(data.contact_id) : null;
        const existingRows = contactId
            ? await query(
                "SELECT * FROM prospect_qualifications WHERE organization_id = ? AND company_id = ? AND contact_id = ? LIMIT 1",
                [Number(orgId), companyId, contactId]
            )
            : await query(
                "SELECT * FROM prospect_qualifications WHERE organization_id = ? AND company_id = ? AND contact_id IS NULL LIMIT 1",
                [Number(orgId), companyId]
            );
        const existing = mapQualification(existingRows[0]);
        if (existing) {
            await execute(
                `UPDATE prospect_qualifications
                 SET campaign_id = COALESCE(?, campaign_id),
                     score = ?,
                     status = ?,
                     threshold_used = ?,
                     factor_scores = ?,
                     explanation = ?,
                     evidence = ?,
                     missing_info = ?,
                     nova_lead_id = COALESCE(?, nova_lead_id)
                 WHERE id = ? AND organization_id = ?`,
                [
                    data.campaign_id ? Number(data.campaign_id) : null,
                    Number(data.score || 0),
                    String(data.status || "REVIEW").toUpperCase(),
                    Number(data.threshold_used || 60),
                    serializeJson(data.factor_scores, {}),
                    String(data.explanation || ""),
                    serializeJson(data.evidence, []),
                    serializeJson(data.missing_info, []),
                    data.nova_lead_id ? Number(data.nova_lead_id) : null,
                    existing.id,
                    Number(orgId),
                ]
            );
            return this.findById(existing.id, orgId);
        }

        const res = await execute(
            `INSERT INTO prospect_qualifications
             (organization_id, campaign_id, company_id, contact_id, score, status, threshold_used, factor_scores, explanation, evidence, missing_info, nova_lead_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                Number(orgId),
                data.campaign_id ? Number(data.campaign_id) : null,
                companyId,
                contactId,
                Number(data.score || 0),
                String(data.status || "REVIEW").toUpperCase(),
                Number(data.threshold_used || 60),
                serializeJson(data.factor_scores, {}),
                String(data.explanation || ""),
                serializeJson(data.evidence, []),
                serializeJson(data.missing_info, []),
                data.nova_lead_id ? Number(data.nova_lead_id) : null,
            ]
        );
        return this.findById(res.insertId, orgId);
    },

    async findById(id, orgId) {
        const rows = await query(
            `SELECT pq.*, c.name AS company_name, c.domain AS company_domain, c.website AS company_website,
                    c.industry AS company_industry, c.country AS company_country, c.company_size AS company_size,
                    dc.full_name AS contact_name, dc.first_name AS contact_first_name, dc.last_name AS contact_last_name,
                    dc.job_title AS contact_title, dc.email AS contact_email,
                    dc.email_verification_status AS email_verification_status, dc.phone AS contact_phone
             FROM prospect_qualifications pq
             LEFT JOIN discovered_companies c ON c.id = pq.company_id
             LEFT JOIN discovered_contacts dc ON dc.id = pq.contact_id
             WHERE pq.id = ? AND pq.organization_id = ? LIMIT 1`,
            [Number(id), Number(orgId)]
        );
        return mapQualification(rows[0]);
    },

    async list(orgId, { campaignId = null, status = "", minScore = null, limit = 100, skip = 0 } = {}) {
        const where = ["pq.organization_id = ?"];
        const params = [Number(orgId)];
        if (campaignId) {
            where.push("pq.campaign_id = ?");
            params.push(Number(campaignId));
        }
        if (status) {
            where.push("pq.status = ?");
            params.push(String(status).toUpperCase());
        }
        if (minScore !== null && minScore !== undefined && minScore !== "") {
            where.push("pq.score >= ?");
            params.push(Number(minScore));
        }
        const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
        const safeSkip = Math.max(Number(skip) || 0, 0);
        const rows = await query(
            `SELECT pq.*, c.name AS company_name, c.domain AS company_domain, c.website AS company_website,
                    c.industry AS company_industry, c.country AS company_country, c.company_size AS company_size,
                    dc.full_name AS contact_name, dc.first_name AS contact_first_name, dc.last_name AS contact_last_name,
                    dc.job_title AS contact_title, dc.email AS contact_email,
                    dc.email_verification_status AS email_verification_status, dc.phone AS contact_phone
             FROM prospect_qualifications pq
             LEFT JOIN discovered_companies c ON c.id = pq.company_id
             LEFT JOIN discovered_contacts dc ON dc.id = pq.contact_id
             WHERE ${where.join(" AND ")}
             ORDER BY pq.score DESC, pq.created_at DESC
             LIMIT ${safeLimit} OFFSET ${safeSkip}`,
            params
        );
        return rows.map(mapQualification);
    },
};

export const ProspectingJob = {
    async createOrGet(orgId, campaignId, data = {}) {
        const idempotencyKey = String(data.idempotency_key || `${campaignId}:${data.job_type || "RUN"}:${Date.now()}`);
        const existingRows = await query(
            "SELECT * FROM prospecting_jobs WHERE organization_id = ? AND idempotency_key = ? LIMIT 1",
            [Number(orgId), idempotencyKey]
        );
        if (existingRows[0]) return { job: mapJob(existingRows[0]), created: false };

        const res = await execute(
            `INSERT INTO prospecting_jobs
             (organization_id, campaign_id, job_type, bullmq_job_id, idempotency_key, status, cursor_state)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                Number(orgId),
                Number(campaignId),
                String(data.job_type || "PIPELINE_RUN").toUpperCase(),
                data.bullmq_job_id ? String(data.bullmq_job_id) : null,
                idempotencyKey,
                String(data.status || "QUEUED").toUpperCase(),
                serializeJson(data.cursor_state, {}),
            ]
        );
        const rows = await query("SELECT * FROM prospecting_jobs WHERE id = ? LIMIT 1", [res.insertId]);
        return { job: mapJob(rows[0]), created: true };
    },

    async updateById(id, orgId, updates = {}) {
        const fields = [];
        const params = [];
        for (const key of ["bullmq_job_id", "status", "cursor_state", "attempts", "result_summary", "error_message", "started_at", "completed_at"]) {
            if (updates[key] === undefined) continue;
            fields.push(`${key} = ?`);
            if (key === "cursor_state" || key === "result_summary") {
                params.push(serializeJson(updates[key]));
            } else {
                params.push(updates[key]);
            }
        }
        if (!fields.length) return null;
        params.push(Number(id), Number(orgId));
        await execute(
            `UPDATE prospecting_jobs SET ${fields.join(", ")} WHERE id = ? AND organization_id = ?`,
            params
        );
        const rows = await query("SELECT * FROM prospecting_jobs WHERE id = ? AND organization_id = ? LIMIT 1", [Number(id), Number(orgId)]);
        return mapJob(rows[0]);
    },

    async listByCampaign(orgId, campaignId, limit = 50) {
        const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
        const rows = await query(
            `SELECT * FROM prospecting_jobs WHERE organization_id = ? AND campaign_id = ? ORDER BY created_at DESC LIMIT ${safeLimit}`,
            [Number(orgId), Number(campaignId)]
        );
        return rows.map(mapJob);
    },
};

export const ProspectingImportLog = {
    async findByIdempotencyKey(orgId, idempotencyKey) {
        const rows = await query(
            "SELECT * FROM prospecting_import_logs WHERE organization_id = ? AND idempotency_key = ? LIMIT 1",
            [Number(orgId), String(idempotencyKey)]
        );
        return mapImportLog(rows[0]);
    },

    async record(orgId, data = {}) {
        const key = String(data.idempotency_key);
        const existing = await this.findByIdempotencyKey(orgId, key);
        if (existing) {
            await execute(
                `UPDATE prospecting_import_logs
                 SET nova_lead_id = COALESCE(?, nova_lead_id),
                     status = ?,
                     response_snapshot = ?,
                     error_message = ?
                 WHERE id = ? AND organization_id = ?`,
                [
                    data.nova_lead_id ? Number(data.nova_lead_id) : null,
                    String(data.status || existing.status).toUpperCase(),
                    serializeJson(data.response_snapshot, {}),
                    data.error_message || null,
                    existing.id,
                    Number(orgId),
                ]
            );
            return this.findByIdempotencyKey(orgId, key);
        }

        await execute(
            `INSERT INTO prospecting_import_logs
             (organization_id, campaign_id, qualification_id, company_id, contact_id, idempotency_key, nova_lead_id, status, payload_snapshot, response_snapshot, error_message)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                Number(orgId),
                data.campaign_id ? Number(data.campaign_id) : null,
                data.qualification_id ? Number(data.qualification_id) : null,
                data.company_id ? Number(data.company_id) : null,
                data.contact_id ? Number(data.contact_id) : null,
                key,
                data.nova_lead_id ? Number(data.nova_lead_id) : null,
                String(data.status || "PENDING").toUpperCase(),
                serializeJson(data.payload_snapshot, {}),
                serializeJson(data.response_snapshot, {}),
                data.error_message || null,
            ]
        );
        return this.findByIdempotencyKey(orgId, key);
    },

    async list(orgId, { campaignId = null, status = "", limit = 100, skip = 0 } = {}) {
        const where = ["pil.organization_id = ?"];
        const params = [Number(orgId)];
        if (campaignId) {
            where.push("pil.campaign_id = ?");
            params.push(Number(campaignId));
        }
        if (status) {
            where.push("pil.status = ?");
            params.push(String(status).toUpperCase());
        }
        const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
        const safeSkip = Math.max(Number(skip) || 0, 0);
        const rows = await query(
            `SELECT pil.*, c.name AS company_name, dc.full_name AS contact_name, dc.email AS contact_email
             FROM prospecting_import_logs pil
             LEFT JOIN discovered_companies c ON c.id = pil.company_id
             LEFT JOIN discovered_contacts dc ON dc.id = pil.contact_id
             WHERE ${where.join(" AND ")}
             ORDER BY pil.created_at DESC
             LIMIT ${safeLimit} OFFSET ${safeSkip}`,
            params
        );
        return rows.map(mapImportLog);
    },
};

export const ProspectingProviderConfig = {
    async list(orgId, includeSecrets = false) {
        const rows = await query(
            "SELECT * FROM prospecting_provider_configs WHERE organization_id = ? ORDER BY category ASC, provider_key ASC",
            [Number(orgId)]
        );
        return rows.map((r) => mapProviderConfig(r, includeSecrets));
    },

    async upsert(orgId, providerKey, data = {}) {
        const rows = await query(
            "SELECT * FROM prospecting_provider_configs WHERE organization_id = ? AND provider_key = ? LIMIT 1",
            [Number(orgId), String(providerKey)]
        );
        const existingRaw = rows[0] || null;
        const existingSecrets = existingRaw?.secrets_encrypted
            ? parseJson(decryptSecret(existingRaw.secrets_encrypted), {})
            : {};
        const incomingSecrets = data.secrets && typeof data.secrets === "object" ? data.secrets : {};
        const mergedSecrets = { ...existingSecrets };
        for (const [k, v] of Object.entries(incomingSecrets)) {
            if (v === null || v === "") {
                delete mergedSecrets[k];
            } else if (typeof v === "string" && !v.includes("****")) {
                mergedSecrets[k] = v.trim();
            }
        }
        const encrypted = Object.keys(mergedSecrets).length
            ? encryptSecret(JSON.stringify(mergedSecrets))
            : null;

        if (!existingRaw) {
            await execute(
                `INSERT INTO prospecting_provider_configs
                 (organization_id, provider_key, category, enabled, settings, secrets_encrypted, quota_limit, quota_used)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
                [
                    Number(orgId),
                    String(providerKey),
                    String(data.category || "discovery"),
                    data.enabled ? 1 : 0,
                    serializeJson(data.settings, {}),
                    encrypted,
                    data.quota_limit !== undefined && data.quota_limit !== null ? Number(data.quota_limit) : null,
                ]
            );
        } else {
            const existingSettings = parseJson(existingRaw.settings, {});
            await execute(
                `UPDATE prospecting_provider_configs
                 SET category = ?,
                     enabled = ?,
                     settings = ?,
                     secrets_encrypted = ?,
                     quota_limit = ?
                 WHERE organization_id = ? AND provider_key = ?`,
                [
                    String(data.category || existingRaw.category),
                    data.enabled !== undefined ? (data.enabled ? 1 : 0) : existingRaw.enabled,
                    serializeJson(data.settings !== undefined ? { ...existingSettings, ...data.settings } : existingSettings, {}),
                    encrypted,
                    data.quota_limit !== undefined ? (data.quota_limit === null ? null : Number(data.quota_limit)) : existingRaw.quota_limit,
                    Number(orgId),
                    String(providerKey),
                ]
            );
        }
        const refreshed = await query(
            "SELECT * FROM prospecting_provider_configs WHERE organization_id = ? AND provider_key = ? LIMIT 1",
            [Number(orgId), String(providerKey)]
        );
        return mapProviderConfig(refreshed[0], false);
    },
};

export async function getProspectingOverviewMetrics(orgId) {
    const id = Number(orgId);
    const [
        companiesCount,
        profiledCount,
        signalsCount,
        contactsCount,
        verifiedCount,
        qualifiedCount,
        importedCount,
        failedImportsCount,
        activeCampaignsCount,
    ] = await Promise.all([
        query("SELECT COUNT(*) AS c FROM discovered_companies WHERE organization_id = ?", [id]),
        query("SELECT COUNT(*) AS c FROM discovered_companies WHERE organization_id = ? AND profile_status = 'PROFILED'", [id]),
        query("SELECT COUNT(*) AS c FROM company_signals WHERE organization_id = ?", [id]),
        query("SELECT COUNT(*) AS c FROM discovered_contacts WHERE organization_id = ?", [id]),
        query("SELECT COUNT(*) AS c FROM discovered_contacts WHERE organization_id = ? AND email_verification_status IN ('verified', 'deliverable')", [id]),
        query("SELECT COUNT(*) AS c FROM prospect_qualifications WHERE organization_id = ? AND status IN ('QUALIFIED', 'IMPORTED')", [id]),
        query("SELECT COUNT(*) AS c FROM prospecting_import_logs WHERE organization_id = ? AND status IN ('IMPORTED', 'UPDATED')", [id]),
        query("SELECT COUNT(*) AS c FROM prospecting_import_logs WHERE organization_id = ? AND status = 'FAILED'", [id]),
        query("SELECT COUNT(*) AS c FROM prospecting_campaigns WHERE organization_id = ? AND status = 'RUNNING'", [id]),
    ]);

    return {
        companiesDiscovered: Number(companiesCount[0]?.c || 0),
        companiesProfiled: Number(profiledCount[0]?.c || 0),
        buyingSignalsDetected: Number(signalsCount[0]?.c || 0),
        decisionMakersFound: Number(contactsCount[0]?.c || 0),
        emailsVerified: Number(verifiedCount[0]?.c || 0),
        qualifiedProspects: Number(qualifiedCount[0]?.c || 0),
        leadsImported: Number(importedCount[0]?.c || 0),
        failedImports: Number(failedImportsCount[0]?.c || 0),
        activeCampaigns: Number(activeCampaignsCount[0]?.c || 0),
    };
}
