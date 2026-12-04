import { SenderAccount } from "../models/sender-account.model.js";
import { emailAccountService } from "../services/email/emailAccount.service.js";
import { ASE_ADMIN_ROLES, roleAllowed } from "../services/ase/roles.constants.js";

export function requireEmailAccountScopePermission(req, res, next) {
    const scope = req.body?.scope === "user" ? "user" : "organization";
    if (scope === "organization" && !roleAllowed(req.user?.role, ASE_ADMIN_ROLES)) {
        return res.status(403).json({ error: "Forbidden: Only organization admins can add organization email accounts" });
    }
    return next();
}

export async function requireEmailAccountAccess(req, res, next) {
    try {
        const orgId = Number(req.user?.organization_id || 1);
        const account = await SenderAccount.findById(req.params.id, orgId);
        if (!account) {
            return res.status(404).json({ error: "Email account not found" });
        }
        if (!emailAccountService.canAccessAccount(account, req.user)) {
            return res.status(403).json({ error: "Forbidden: You do not have access to this email account" });
        }
        req.emailAccount = account;
        return next();
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
}

export async function requireEmailAccountManage(req, res, next) {
    try {
        const orgId = Number(req.user?.organization_id || 1);
        const account = await SenderAccount.findById(req.params.id, orgId);
        if (!account) {
            return res.status(404).json({ error: "Email account not found" });
        }
        if (!emailAccountService.canManageAccount(account, req.user)) {
            return res.status(403).json({ error: "Forbidden: You do not have permission to manage this email account" });
        }
        req.emailAccount = account;
        return next();
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
}
