import { Router } from "express";
import { authenticate, requireAseRole } from "../middleware/auth.middleware.js";
import {
    analyzeWebsite,
    completeOnboarding,
    getOnboarding,
    getOnboardingStatus,
    patchOnboardingStep,
    saveOnboarding,
} from "../controllers/Prospecting/prospecting.controller.js";

const router = Router();

router.get("/", authenticate, requireAseRole, getOnboarding);
router.post("/", authenticate, requireAseRole, saveOnboarding);
router.put("/", authenticate, requireAseRole, saveOnboarding);
router.get("/status", authenticate, requireAseRole, getOnboardingStatus);
router.patch("/step/:stepNumber", authenticate, requireAseRole, patchOnboardingStep);
router.post("/complete", authenticate, requireAseRole, completeOnboarding);
router.post("/analyze-website", authenticate, requireAseRole, analyzeWebsite);

export default router;
