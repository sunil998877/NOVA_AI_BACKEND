import { execute, query } from "../config/db.js";
import { crmConnectionSchema } from "../schema/crm-connection.schema.js";
import { mapRow } from "./mapRow.js";

const { table, columns } = crmConnectionSchema;

export const CrmConnection = {
    async find(userId, provider) {
        const rows = await query(
            `SELECT ${columns} FROM ${table} WHERE user_id = ? AND provider = ? LIMIT 1`,
            [Number(userId), String(provider)]
        );
        return mapRow(rows[0]);
    },

    async findByPortal(provider, portalId) {
        if (!portalId) return [];
        const rows = await query(
            `SELECT ${columns} FROM ${table} WHERE provider = ? AND portal_id = ?`,
            [String(provider), String(portalId)]
        );
        return rows.map(mapRow);
    },

    async upsert({
        organizationId = 1,
        userId,
        provider,
        accessToken,
        refreshToken = null,
        expiresAt = null,
        portalId = null,
    }) {
        await execute(
            `INSERT INTO ${table} (organization_id, user_id, provider, access_token, refresh_token, expires_at, portal_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                access_token = VALUES(access_token),
                refresh_token = COALESCE(VALUES(refresh_token), refresh_token),
                expires_at = VALUES(expires_at),
                portal_id = COALESCE(VALUES(portal_id), portal_id)`,
            [
                Number(organizationId || 1),
                Number(userId),
                String(provider),
                String(accessToken),
                refreshToken ?? null,
                expiresAt ?? null,
                portalId ?? null,
            ]
        );
        return this.find(userId, provider);
    },

    async markSynced(userId, provider) {
        await execute(
            `UPDATE ${table} SET last_synced_at = NOW() WHERE user_id = ? AND provider = ?`,
            [Number(userId), String(provider)]
        );
    },

    async remove(userId, provider) {
        await execute(
            `DELETE FROM ${table} WHERE user_id = ? AND provider = ?`,
            [Number(userId), String(provider)]
        );
    },
};
