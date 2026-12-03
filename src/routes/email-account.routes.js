import { Router } from "express";
import { authenticate, requireAseAdmin, requireOrg } from "../middleware/auth.middleware.js";
import {
    requireEmailAccountAccess,
    requireEmailAccountManage,
    requireEmailAccountScopePermission,
} from "../middleware/emailAccountAuth.middleware.js";
import {
    listProviders,
    listEmailAccounts,
    getEmailAccount,
    addEmailAccount,
    testSmtpConnection,
    verifyEmailAccount,
    updateEmailAccount,
    setDefaultEmailAccount,
    disconnectEmailAccount,
    deleteEmailAccount,
    startOAuthConnect,
    exchangeOAuthPopup,
    handleOAuthCallback,
    getOrganizationEmailPolicy,
    updateOrganizationEmailPolicy,
    assignCampaignSenderAccount,
    getSelectedSender,
    selectSenderAccount,
} from "../controllers/EmailAccount/emailAccount.controller.js";

const router = Router();

router.get("/oauth/:provider/callback", handleOAuthCallback);

router.use(authenticate, requireOrg);

router.get("/providers", listProviders);
router.post("/test-connection", testSmtpConnection);
router.get("/oauth/:provider/start", startOAuthConnect);
router.post("/oauth/:provider/exchange", exchangeOAuthPopup);
router.get("/organization/policy", getOrganizationEmailPolicy);
router.put("/organization/policy", requireAseAdmin, updateOrganizationEmailPolicy);
router.patch("/organization/policy", requireAseAdmin, updateOrganizationEmailPolicy);
router.get("/selected-sender", getSelectedSender);
router.put("/select-sender", selectSenderAccount);

router.get("/", listEmailAccounts);
router.post("/", requireEmailAccountScopePermission, addEmailAccount);
router.get("/:id", requireEmailAccountAccess, getEmailAccount);
router.patch("/:id", requireEmailAccountManage, updateEmailAccount);
router.put("/:id", requireEmailAccountManage, updateEmailAccount);
router.delete("/:id", requireEmailAccountManage, deleteEmailAccount);
router.post("/:id/verify", requireEmailAccountManage, verifyEmailAccount);
router.post("/:id/set-default", requireEmailAccountManage, setDefaultEmailAccount);
router.post("/:id/disconnect", requireEmailAccountManage, disconnectEmailAccount);
router.put("/campaigns/:campaignId/sender", assignCampaignSenderAccount);

export default router;
