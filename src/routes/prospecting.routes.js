import { Router } from "express";
import rateLimit from "express-rate-limit";
import { authenticate, requireAseAdmin, requireAseRole } from "../middleware/auth.middleware.js";
import { authenticateLeadApi } from "../middleware/leadApiKey.middleware.js";
import {
    analyzeWebsite,
    cancelCampaign,
    createCampaign,
    getCampaignDetail,
    getOnboarding,
    getProspectingOverview,
    getProviders,
    importQualification,
    internalImportLead,
    listCampaigns,
    listCompanies,
    listContacts,
    listImports,
    listQualifications,
    listSignals,
    pauseCampaign,
    resumeCampaign,
    runAutoProspecting,
    saveOnboarding,
    startCampaign,
    updateProvider,
} from "../controllers/Prospecting/prospecting.controller.js";

const router = Router();

const prospectingImportLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many prospecting import requests." },
});

router.post("/internal/import", prospectingImportLimiter, authenticateLeadApi, internalImportLead);

router.get("/overview", authenticate, requireAseRole, getProspectingOverview);
router.post("/auto-run", authenticate, requireAseRole, runAutoProspecting);
router.get("/onboarding", authenticate, requireAseRole, getOnboarding);
router.put("/onboarding", authenticate, requireAseRole, saveOnboarding);
router.post("/onboarding/analyze-website", authenticate, requireAseRole, analyzeWebsite);

router.get("/campaigns", authenticate, requireAseRole, listCampaigns);
router.post("/campaigns", authenticate, requireAseRole, createCampaign);
router.get("/campaigns/:id", authenticate, requireAseRole, getCampaignDetail);
router.post("/campaigns/:id/start", authenticate, requireAseRole, startCampaign);
router.post("/campaigns/:id/pause", authenticate, requireAseRole, pauseCampaign);
router.post("/campaigns/:id/resume", authenticate, requireAseRole, resumeCampaign);
router.post("/campaigns/:id/cancel", authenticate, requireAseRole, cancelCampaign);

router.get("/companies", authenticate, requireAseRole, listCompanies);
router.get("/signals", authenticate, requireAseRole, listSignals);
router.get("/contacts", authenticate, requireAseRole, listContacts);
router.get("/qualifications", authenticate, requireAseRole, listQualifications);
router.post("/qualifications/:id/import", authenticate, requireAseRole, importQualification);
router.get("/imports", authenticate, requireAseRole, listImports);

router.get("/providers", authenticate, requireAseAdmin, getProviders);
router.put("/providers/:providerKey", authenticate, requireAseAdmin, updateProvider);

export default router;
