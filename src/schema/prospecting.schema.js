export const prospectingProfileSchema = {
    table: "prospecting_profiles",
    columns:
        "id, organization_id, user_id, onboarding_completed, onboarding_step, company_info, icp_config, signals_contact_config, outreach_config, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS prospecting_profiles (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        user_id INT NULL,
        onboarding_completed TINYINT(1) NOT NULL DEFAULT 0,
        onboarding_step INT NOT NULL DEFAULT 1,
        company_info JSON NULL,
        icp_config JSON NULL,
        signals_contact_config JSON NULL,
        outreach_config JSON NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_prosp_profile_org (organization_id),
        INDEX idx_prosp_profile_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const prospectingCampaignSchema = {
    table: "prospecting_campaigns",
    columns:
        "id, organization_id, user_id, profile_id, name, status, dry_run, target_count, min_qualification_score, auto_import, discovery_providers, icp_snapshot, signals_snapshot, outreach_snapshot, stats, last_error, started_at, paused_at, completed_at, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS prospecting_campaigns (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        user_id INT NULL,
        profile_id INT NULL,
        name VARCHAR(255) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
        dry_run TINYINT(1) NOT NULL DEFAULT 1,
        target_count INT NOT NULL DEFAULT 10,
        min_qualification_score INT NOT NULL DEFAULT 60,
        auto_import TINYINT(1) NOT NULL DEFAULT 0,
        discovery_providers JSON NULL,
        icp_snapshot JSON NULL,
        signals_snapshot JSON NULL,
        outreach_snapshot JSON NULL,
        stats JSON NULL,
        last_error TEXT NULL,
        started_at DATETIME NULL,
        paused_at DATETIME NULL,
        completed_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_prosp_camp_org_status (organization_id, status),
        INDEX idx_prosp_camp_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const discoveredCompanySchema = {
    table: "discovered_companies",
    columns:
        "id, organization_id, campaign_id, name, domain, website, industry, country, city, region, company_size, company_type, phone, source, source_url, external_id, discovery_evidence, profile_status, profile_data, profiled_at, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS discovered_companies (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        campaign_id INT NULL,
        name VARCHAR(255) NOT NULL,
        domain VARCHAR(255) NULL,
        website VARCHAR(512) NULL,
        industry VARCHAR(128) NULL,
        country VARCHAR(128) NULL,
        city VARCHAR(128) NULL,
        region VARCHAR(128) NULL,
        company_size VARCHAR(64) NULL,
        company_type VARCHAR(32) NULL,
        phone VARCHAR(64) NULL,
        source VARCHAR(64) NOT NULL,
        source_url VARCHAR(512) NULL,
        external_id VARCHAR(255) NULL,
        discovery_evidence JSON NULL,
        profile_status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
        profile_data JSON NULL,
        profiled_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_disc_comp_org_domain (organization_id, domain),
        UNIQUE KEY uq_disc_comp_org_ext (organization_id, external_id),
        INDEX idx_disc_comp_camp (organization_id, campaign_id),
        INDEX idx_disc_comp_status (organization_id, profile_status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const companySignalSchema = {
    table: "company_signals",
    columns:
        "id, organization_id, campaign_id, company_id, signal_type, signal_code, title, evidence, source_url, observed_at, confidence, verification_status, metadata, created_at",
    createTable: `CREATE TABLE IF NOT EXISTS company_signals (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        campaign_id INT NULL,
        company_id INT NOT NULL,
        signal_type VARCHAR(64) NOT NULL,
        signal_code VARCHAR(64) NOT NULL,
        title VARCHAR(255) NOT NULL,
        evidence TEXT NOT NULL,
        source_url VARCHAR(512) NULL,
        observed_at DATETIME NOT NULL,
        confidence DECIMAL(4,3) NOT NULL DEFAULT 0.500,
        verification_status VARCHAR(32) NOT NULL DEFAULT 'OBSERVED',
        metadata JSON NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_comp_sig_org_comp (organization_id, company_id),
        INDEX idx_comp_sig_camp (organization_id, campaign_id),
        INDEX idx_comp_sig_type (organization_id, signal_type)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const discoveredContactSchema = {
    table: "discovered_contacts",
    columns:
        "id, organization_id, campaign_id, company_id, first_name, last_name, full_name, job_title, seniority, department, profile_url, source, source_url, confidence, email, email_pattern, email_verification_status, email_verified_at, phone, phone_status, phone_country, consent_basis, metadata, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS discovered_contacts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        campaign_id INT NULL,
        company_id INT NOT NULL,
        first_name VARCHAR(128) NULL,
        last_name VARCHAR(128) NULL,
        full_name VARCHAR(255) NULL,
        job_title VARCHAR(255) NULL,
        seniority VARCHAR(64) NULL,
        department VARCHAR(128) NULL,
        profile_url VARCHAR(512) NULL,
        source VARCHAR(64) NOT NULL,
        source_url VARCHAR(512) NULL,
        confidence DECIMAL(4,3) NOT NULL DEFAULT 0.500,
        email VARCHAR(255) NULL,
        email_pattern VARCHAR(64) NULL,
        email_verification_status VARCHAR(32) NOT NULL DEFAULT 'unknown',
        email_verified_at DATETIME NULL,
        phone VARCHAR(64) NULL,
        phone_status VARCHAR(32) NULL,
        phone_country VARCHAR(8) NULL,
        consent_basis VARCHAR(64) NOT NULL DEFAULT 'UNKNOWN',
        metadata JSON NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_disc_contact_org_comp_email (organization_id, company_id, email),
        INDEX idx_disc_contact_comp (organization_id, company_id),
        INDEX idx_disc_contact_camp (organization_id, campaign_id),
        INDEX idx_disc_contact_verify (organization_id, email_verification_status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const prospectQualificationSchema = {
    table: "prospect_qualifications",
    columns:
        "id, organization_id, campaign_id, company_id, contact_id, score, status, threshold_used, factor_scores, explanation, evidence, missing_info, nova_lead_id, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS prospect_qualifications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        campaign_id INT NULL,
        company_id INT NOT NULL,
        contact_id INT NULL,
        score INT NOT NULL DEFAULT 0,
        status VARCHAR(32) NOT NULL DEFAULT 'REVIEW',
        threshold_used INT NOT NULL DEFAULT 60,
        factor_scores JSON NULL,
        explanation TEXT NULL,
        evidence JSON NULL,
        missing_info JSON NULL,
        nova_lead_id INT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_qual_org_comp_contact (organization_id, company_id, contact_id),
        INDEX idx_qual_org_status (organization_id, status),
        INDEX idx_qual_camp (organization_id, campaign_id),
        INDEX idx_qual_lead (organization_id, nova_lead_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const prospectingJobSchema = {
    table: "prospecting_jobs",
    columns:
        "id, organization_id, campaign_id, job_type, bullmq_job_id, idempotency_key, status, cursor_state, attempts, result_summary, error_message, started_at, completed_at, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS prospecting_jobs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        campaign_id INT NOT NULL,
        job_type VARCHAR(48) NOT NULL,
        bullmq_job_id VARCHAR(128) NULL,
        idempotency_key VARCHAR(160) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'QUEUED',
        cursor_state JSON NULL,
        attempts INT NOT NULL DEFAULT 0,
        result_summary JSON NULL,
        error_message TEXT NULL,
        started_at DATETIME NULL,
        completed_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_prosp_job_idem (organization_id, idempotency_key),
        INDEX idx_prosp_job_camp_status (organization_id, campaign_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const prospectingImportLogSchema = {
    table: "prospecting_import_logs",
    columns:
        "id, organization_id, campaign_id, qualification_id, company_id, contact_id, idempotency_key, nova_lead_id, status, payload_snapshot, response_snapshot, error_message, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS prospecting_import_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        campaign_id INT NULL,
        qualification_id INT NULL,
        company_id INT NULL,
        contact_id INT NULL,
        idempotency_key VARCHAR(160) NOT NULL,
        nova_lead_id INT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
        payload_snapshot JSON NULL,
        response_snapshot JSON NULL,
        error_message TEXT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_prosp_import_idem (organization_id, idempotency_key),
        INDEX idx_prosp_import_org_status (organization_id, status),
        INDEX idx_prosp_import_camp (organization_id, campaign_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const prospectingProviderConfigSchema = {
    table: "prospecting_provider_configs",
    columns:
        "id, organization_id, provider_key, category, enabled, settings, secrets_encrypted, quota_limit, quota_used, quota_reset_at, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS prospecting_provider_configs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL,
        provider_key VARCHAR(64) NOT NULL,
        category VARCHAR(32) NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 0,
        settings JSON NULL,
        secrets_encrypted TEXT NULL,
        quota_limit INT NULL,
        quota_used INT NOT NULL DEFAULT 0,
        quota_reset_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_prosp_prov_org_key (organization_id, provider_key),
        INDEX idx_prosp_prov_org_cat (organization_id, category)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

export const prospectingSchemas = [
    prospectingProfileSchema,
    prospectingCampaignSchema,
    discoveredCompanySchema,
    companySignalSchema,
    discoveredContactSchema,
    prospectQualificationSchema,
    prospectingJobSchema,
    prospectingImportLogSchema,
    prospectingProviderConfigSchema,
];
