export const crmConnectionSchema = {
    table: "crm_connections",
    columns:
        "id, organization_id, user_id, provider, access_token, refresh_token, expires_at, portal_id, last_synced_at, created_at, updated_at",
    createTable: `CREATE TABLE IF NOT EXISTS crm_connections (
        id INT AUTO_INCREMENT PRIMARY KEY,
        organization_id INT NOT NULL DEFAULT 1,
        user_id INT NOT NULL,
        provider VARCHAR(32) NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT NULL,
        expires_at DATETIME NULL,
        portal_id VARCHAR(64) NULL,
        last_synced_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_crm_user_provider (user_id, provider),
        INDEX idx_crm_provider_portal (provider, portal_id),
        INDEX idx_crm_org (organization_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};
