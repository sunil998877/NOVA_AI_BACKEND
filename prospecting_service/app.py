import hmac
import re
from typing import Any, Dict, List
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from .ai.prompt_manager import website_analysis_prompts
from .ai.runtime import AIRuntime
from .config import load_settings
from .modules.decision_makers import discover_decision_makers
from .modules.discovery import DISCOVERY_PROVIDERS, discover_companies
from .modules.enrichment import enrich_contacts
from .modules.profiler import profile_company_website
from .modules.qualification import qualify_prospect
from .modules.signals import detect_buying_signals
from .modules.verification import verify_email_address
from .modules.pipeline import run_prospecting_pipeline
from .schemas import (
    DecisionMakerRequest,
    DiscoveryRequest,
    EnrichVerifyRequest,
    PipelineRunRequest,
    ProfileRequest,
    QualifyRequest,
    WebsiteAnalyzeRequest,
)

settings = load_settings()
ai_runtime = AIRuntime(settings=settings)
app = FastAPI(title="NOVA AI Prospecting Service", version="1.0.0")


@app.middleware("http")
async def verify_service_secret(request: Request, call_next):
    if request.url.path in ("/health", "/"):
        return await call_next(request)
    expected = load_settings().service_secret
    if expected:
        provided = request.headers.get("X-Service-Secret", "")
        if not provided or not hmac.compare_digest(provided, expected):
            return JSONResponse({"detail": "Unauthorized service request"}, status_code=401)
    return await call_next(request)


@app.get("/health")
def health():
    active_ai = ai_runtime.select_provider()
    return {
        "ok": True,
        "service": "nova-prospecting",
        "ai_provider": active_ai.name if active_ai else "deterministic_only",
        "discovery_providers": sorted(DISCOVERY_PROVIDERS.keys()),
    }


@app.get("/")
def root():
    return health()


@app.post("/v1/analyze-website")
async def analyze_website(body: WebsiteAnalyzeRequest):
    profile = await profile_company_website(body.website_url, body.company_name)
    if profile.get("status") != "PROFILED":
        raise HTTPException(status_code=422, detail=f"Could not read website ({profile.get('error', 'unreachable')})")

    pages = profile.get("pages") or []
    combined_text = "\n\n".join(
        f"[{p.get('page_type', 'page')}] {p.get('title', '')}\n{p.get('description', '')}\n{p.get('text_excerpt', '')}"
        for p in pages[:5]
    )

    extracted: Dict[str, Any] = {
        "company_name": body.company_name or (pages[0].get("title", "").split("|")[0].split("-")[0].strip() if pages else ""),
        "company_website": profile.get("website") or body.website_url,
        "product_name": "",
        "product_website_url": profile.get("website") or body.website_url,
        "product_description": profile.get("summary") or "",
        "problems_solved": [],
        "product_pricing": "",
        "main_offer": "",
        "unique_value_proposition": "",
        "target_industries": [],
        "source": "deterministic_scrape",
    }

    price_match = re.search(r"(\$\s?\d[\d,]*(?:\s*/\s*(?:mo|month|user|seat|year))?)", combined_text, re.I)
    if price_match:
        extracted["product_pricing"] = price_match.group(1)

    if ai_runtime.select_provider():
        sys_p, user_p = website_analysis_prompts(body.website_url, combined_text)
        ai_data, ai_resp = await ai_runtime.complete_json(sys_p, user_p, timeout=30.0, max_retries=1)
        if isinstance(ai_data, dict):
            for key in (
                "company_name",
                "product_name",
                "product_description",
                "product_pricing",
                "main_offer",
                "unique_value_proposition",
            ):
                if ai_data.get(key):
                    extracted[key] = str(ai_data[key]).strip()
            for list_key in ("problems_solved", "target_industries"):
                if isinstance(ai_data.get(list_key), list):
                    extracted[list_key] = [str(x).strip() for x in ai_data[list_key] if str(x).strip()][:10]
            extracted["source"] = f"ai:{ai_resp.provider}"

    return {"ok": True, "extracted": extracted, "technologies": profile.get("technologies") or []}


@app.post("/v1/discover")
async def discover(body: DiscoveryRequest):
    return await discover_companies(
        industries=body.industries,
        countries=body.countries,
        regions=body.regions,
        keywords=body.keywords,
        excluded_industries=body.excluded_industries,
        excluded_companies=body.excluded_companies,
        providers=body.providers,
        provider_secrets=body.provider_secrets,
        provider_settings=body.provider_settings,
        limit=body.limit,
    )


@app.post("/v1/profile")
async def profile_company(body: ProfileRequest):
    profile = await profile_company_website(body.website, body.company_name)
    signals = []
    if profile.get("status") == "PROFILED":
        signals = await detect_buying_signals(profile, hiring_keywords=body.hiring_keywords)
    sanitized = {k: v for k, v in profile.items() if k != "raw_html_by_type"}
    return {"profile": sanitized, "signals": signals}


@app.post("/v1/decision-makers")
async def find_decision_makers(body: DecisionMakerRequest):
    profile = await profile_company_website(body.website or body.domain, body.company_name)
    contacts = await discover_decision_makers(
        profile,
        target_titles=body.target_titles,
        max_contacts=body.max_contacts,
        contact_sources=body.contact_sources,
        provider_secrets=body.provider_secrets,
    )
    return {"contacts": contacts}


@app.post("/v1/enrich-verify")
async def enrich_and_verify(body: EnrichVerifyRequest):
    enriched = await enrich_contacts(
        body.contacts,
        domain=body.domain or body.website,
        company_size=body.company_size,
        enrich_phone=body.enrich_phone,
        provider_secrets=body.provider_secrets,
    )
    if body.verify_email:
        for item in enriched:
            if item.get("email"):
                ver = await verify_email_address(item["email"], provider_secrets=body.provider_secrets)
                item["email_verification_status"] = ver["status"]
                item["email_verified_at"] = ver["verified_at"]
    return {"contacts": enriched}


@app.post("/v1/qualify")
async def qualify(body: QualifyRequest):
    return await qualify_prospect(
        company=body.company,
        profile=body.profile,
        signals=body.signals,
        contact=body.contact,
        icp=body.icp,
        product=body.product,
        rules=body.rules,
        min_score=body.min_score,
        use_ai=body.use_ai,
        ai_runtime=ai_runtime,
    )


@app.post("/v1/pipeline/run")
async def run_pipeline(body: PipelineRunRequest):
    return await run_prospecting_pipeline(body, ai_runtime=ai_runtime)
