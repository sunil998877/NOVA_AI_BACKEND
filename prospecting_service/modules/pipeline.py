from typing import Any, Dict, List, Optional
from ..ai.runtime import AIRuntime
from ..schemas import PipelineRunRequest
from .decision_makers import discover_decision_makers
from .discovery import discover_companies
from .enrichment import enrich_contacts
from .http_safety import normalize_domain
from .nova_client import build_idempotency_key, build_nova_lead_payload, transfer_lead_to_nova
from .profiler import profile_company_website
from .qualification import qualify_prospect
from .signals import detect_buying_signals
from .verification import verify_email_address


async def run_prospecting_pipeline(
    req: PipelineRunRequest,
    *,
    ai_runtime: Optional[AIRuntime] = None,
) -> Dict[str, Any]:
    icp = req.icp_config or {}
    sig_cfg = req.signals_contact_config or {}
    comp_cfg = req.company_info or {}

    discovery_res = await discover_companies(
        industries=icp.get("target_industries") or [],
        countries=icp.get("target_countries") or [],
        regions=icp.get("target_regions") or [],
        keywords=icp.get("company_keywords") or [],
        excluded_industries=icp.get("excluded_industries") or [],
        excluded_companies=icp.get("excluded_companies") or [],
        providers=req.providers or ["osm"],
        provider_secrets=req.provider_secrets or {},
        provider_settings=req.provider_settings or {},
        limit=max(1, min(req.target_count, 100)),
    )

    suppressed = {normalize_domain(d) for d in (req.suppressed_domains or []) if d}
    companies_out: List[Dict[str, Any]] = []
    imports_out: List[Dict[str, Any]] = []
    errors: List[str] = list(discovery_res.get("errors") or [])

    enabled_signals: List[str] = []
    for key in ("hiring_signals", "expansion_signals", "launch_signals", "tech_adoption_signals", "buying_signals"):
        val = sig_cfg.get(key)
        if isinstance(val, bool) and val:
            enabled_signals.append(key.replace("_signals", "").replace("launch", "product_launch"))
        elif isinstance(val, list) and val:
            if key == "hiring_signals":
                enabled_signals.append("hiring")
            else:
                enabled_signals.extend(str(x).lower() for x in val)

    hiring_kw = sig_cfg.get("hiring_signals") if isinstance(sig_cfg.get("hiring_signals"), list) else []
    max_contacts = int(sig_cfg.get("max_contacts_per_company") or 2)
    verify_pref = sig_cfg.get("email_verification_preference", True) is not False
    enrich_phone = bool(sig_cfg.get("phone_enrichment_preference", False))
    contact_sources = sig_cfg.get("contact_sources") or ["website", "schema", "hunter"]
    min_score = int(req.min_qualification_score or sig_cfg.get("min_qualification_score") or 60)

    for raw_company in discovery_res.get("companies") or []:
        dom = normalize_domain(raw_company.get("domain") or raw_company.get("website") or "")
        if dom and dom in suppressed:
            continue

        profile: Dict[str, Any] = {"status": "SKIPPED", "pages": [], "technologies": [], "ats_boards": [], "published_emails": []}
        if raw_company.get("website"):
            profile = await profile_company_website(raw_company["website"], raw_company.get("name", ""))

        signals: List[Dict[str, Any]] = []
        if profile.get("status") == "PROFILED":
            signals = await detect_buying_signals(
                profile,
                hiring_keywords=hiring_kw,
                enabled_signal_types=enabled_signals or None,
            )

        contacts: List[Dict[str, Any]] = []
        if profile.get("status") == "PROFILED":
            contacts = await discover_decision_makers(
                profile,
                target_titles=icp.get("target_titles") or [],
                max_contacts=max_contacts,
                contact_sources=contact_sources,
                provider_secrets=req.provider_secrets or {},
            )

        if contacts and dom:
            contacts = await enrich_contacts(
                contacts,
                domain=dom,
                published_emails=profile.get("published_emails") or [],
                company_size=raw_company.get("company_size") or "",
                company_phone=raw_company.get("phone") or "",
                enrich_phone=enrich_phone,
                provider_secrets=req.provider_secrets or {},
            )
            if verify_pref:
                for c in contacts:
                    if c.get("email") and c.get("email_verification_status") != "verified":
                        ver = await verify_email_address(
                            c["email"],
                            provider_secrets=req.provider_secrets or {},
                            allow_smtp_probe=False,
                        )
                        c["email_verification_status"] = ver["status"]
                        c["email_verified_at"] = ver["verified_at"]

        qualifications: List[Dict[str, Any]] = []
        targets = contacts if contacts else [None]
        for contact in targets:
            qual = await qualify_prospect(
                company=raw_company,
                profile=profile,
                signals=signals,
                contact=contact,
                icp=icp,
                product=comp_cfg,
                rules=sig_cfg.get("qualification_rules") or {},
                min_score=min_score,
                use_ai=bool(ai_runtime and ai_runtime.select_provider()),
                ai_runtime=ai_runtime,
            )
            qual["contact_email"] = contact.get("email") if contact else None
            qual["contact_name"] = contact.get("full_name") if contact else None
            qualifications.append(qual)

            if (
                not req.dry_run
                and req.auto_import
                and req.nova_api_key
                and qual["status"] == "QUALIFIED"
                and contact
                and contact.get("email")
            ):
                idem = build_idempotency_key(req.organization_id, req.campaign_id, contact["email"], dom)
                payload = build_nova_lead_payload(
                    campaign_id=req.campaign_id,
                    company=raw_company,
                    contact=contact,
                    signals=signals,
                    qualification=qual,
                    profile=profile,
                    outreach_config=req.outreach_config,
                )
                transfer = await transfer_lead_to_nova(
                    nova_backend_url=req.nova_backend_url or "http://127.0.0.1:3001",
                    api_key=req.nova_api_key,
                    organization_id=req.organization_id,
                    payload=payload,
                    idempotency_key=idem,
                )
                imports_out.append({
                    "idempotency_key": idem,
                    "email": contact["email"],
                    "company_domain": dom,
                    "transfer": transfer,
                })

        sanitized_profile = {k: v for k, v in profile.items() if k != "raw_html_by_type"}
        companies_out.append({
            "company": raw_company,
            "profile": sanitized_profile,
            "signals": signals,
            "contacts": contacts,
            "qualifications": qualifications,
        })

    return {
        "campaign_id": req.campaign_id,
        "organization_id": req.organization_id,
        "dry_run": req.dry_run,
        "summary": {
            "companies_discovered": len(companies_out),
            "companies_profiled": sum(1 for c in companies_out if c["profile"].get("status") == "PROFILED"),
            "signals_detected": sum(len(c["signals"]) for c in companies_out),
            "contacts_found": sum(len(c["contacts"]) for c in companies_out),
            "emails_verified": sum(
                1 for c in companies_out for p in c["contacts"]
                if p.get("email_verification_status") in ("verified", "deliverable")
            ),
            "qualified_count": sum(
                1 for c in companies_out for q in c["qualifications"] if q.get("status") == "QUALIFIED"
            ),
            "direct_imports": len(imports_out),
        },
        "results": companies_out,
        "imports": imports_out,
        "errors": errors,
    }
