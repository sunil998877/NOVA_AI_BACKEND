import asyncio
import re
from typing import Any, Dict, List, Optional
from ..ai.runtime import AIRuntime
from ..schemas import PipelineRunRequest
from .decision_makers import discover_decision_makers
from .discovery import discover_companies
from .enrichment import ROLE_LOCALS, build_email_address, enrich_contacts
from .http_safety import PUBLIC_FREE_DOMAINS, normalize_domain
from .nova_client import build_idempotency_key, build_nova_lead_payload, transfer_lead_to_nova
from .profiler import profile_company_website
from .qualification import qualify_prospect
from .signals import detect_buying_signals
from .verification import verify_email_address

EXCLUDED_PUBLISHED_LOCAL_RE = re.compile(r"^(no-?reply|donotreply|bounce|mailer-daemon|privacy|abuse|postmaster|sentry|support|careers?|jobs|hr|billing)$", re.I)
ASSET_SUFFIX_RE = re.compile(r"\.(png|jpe?g|gif|svg|webp|css|js|ico)$", re.I)
PREFERRED_ROLE_ORDER = ("sales", "hello", "contact", "info", "hi", "office", "admin", "team")


def _select_published_fallback_contacts(
    profile: Dict[str, Any],
    company_name: str,
    domain: str,
    max_contacts: int,
) -> List[Dict[str, Any]]:
    published = profile.get("published_emails") or []
    candidates: List[tuple[int, str]] = []
    seen: set[str] = set()
    for raw in published:
        addr = str(raw or "").strip().lower()
        if not addr or "@" not in addr or addr in seen:
            continue
        if ASSET_SUFFIX_RE.search(addr):
            continue
        local, _, host = addr.partition("@")
        if host in PUBLIC_FREE_DOMAINS or EXCLUDED_PUBLISHED_LOCAL_RE.match(local):
            continue
        seen.add(addr)
        same_domain_rank = 0 if (domain and host == domain) else 10
        role_rank = PREFERRED_ROLE_ORDER.index(local) if local in PREFERRED_ROLE_ORDER else (8 if local not in ROLE_LOCALS else 9)
        candidates.append((same_domain_rank + role_rank, addr))
    candidates.sort(key=lambda item: item[0])
    out: List[Dict[str, Any]] = []
    label = (company_name or domain or "Company").strip()
    for _, addr in candidates[: max(1, min(max_contacts, 3))]:
        out.append({
            "first_name": "",
            "last_name": "",
            "full_name": f"{label} Contact",
            "job_title": "Company Contact",
            "seniority": "other",
            "profile_url": "",
            "email": addr,
            "email_verification_status": "unknown",
            "source": "website_published",
            "source_url": profile.get("website") or "",
            "confidence": 0.65,
        })
    return out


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
    enrich_phone = sig_cfg.get("phone_enrichment_preference", True) is not False
    contact_sources = sig_cfg.get("contact_sources") or ["website", "schema", "hunter"]
    min_score = int(req.min_qualification_score or sig_cfg.get("min_qualification_score") or 60)

    semaphore = asyncio.Semaphore(4)

    async def _process_company(raw_company: Dict[str, Any]) -> tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
        dom = normalize_domain(raw_company.get("domain") or raw_company.get("website") or "")
        if dom and dom in suppressed:
            return None, []

        async with semaphore:
            profile: Dict[str, Any] = {"status": "SKIPPED", "pages": [], "technologies": [], "ats_boards": [], "published_emails": []}
            if raw_company.get("website"):
                profile = await profile_company_website(raw_company["website"], raw_company.get("name", ""))
                if not raw_company.get("phone") and profile.get("primary_phone"):
                    raw_company["phone"] = profile["primary_phone"]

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
                if not contacts:
                    contacts = _select_published_fallback_contacts(
                        profile,
                        raw_company.get("name", ""),
                        dom,
                        max_contacts,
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
                    exec_role_order = ("founder", "ceo", "director", "owner", "sales", "info", "contact", "hello", "office", "team", "admin")
                    clean_published = sorted(
                        [
                            str(addr).strip().lower()
                            for addr in (profile.get("published_emails") or [])
                            if "@" in str(addr)
                            and str(addr).strip().lower().endswith(f"@{dom}")
                            and not ASSET_SUFFIX_RE.search(str(addr))
                            and not EXCLUDED_PUBLISHED_LOCAL_RE.match(str(addr).strip().lower().split("@", 1)[0])
                        ],
                        key=lambda a: (
                            exec_role_order.index(a.split("@", 1)[0])
                            if a.split("@", 1)[0] in exec_role_order
                            else len(exec_role_order)
                        ),
                    )
                    for c in contacts:
                        if c.get("email") and c.get("email_verification_status") != "verified":
                            ver = await verify_email_address(
                                c["email"],
                                provider_secrets=req.provider_secrets or {},
                                allow_smtp_probe=False,
                            )
                            c["email_verification_status"] = ver["status"]
                            c["email_verified_at"] = ver["verified_at"]
                            if ver["status"] == "invalid":
                                alt_candidates: List[str] = []
                                if c.get("email_pattern"):
                                    for pat in ("{f}", "{fi}{l}", "{f}{l}"):
                                        if pat == c.get("email_pattern"):
                                            continue
                                        cand = build_email_address(pat, c.get("first_name", ""), c.get("last_name", ""), dom)
                                        if cand and cand not in alt_candidates and cand != c["email"]:
                                            alt_candidates.append(cand)
                                for pub_addr in clean_published[:3]:
                                    if pub_addr not in alt_candidates and pub_addr != c["email"]:
                                        alt_candidates.append(pub_addr)
                                for alt in alt_candidates[:5]:
                                    alt_ver = await verify_email_address(
                                        alt,
                                        provider_secrets=req.provider_secrets or {},
                                        allow_smtp_probe=False,
                                    )
                                    if alt_ver["status"] in ("verified", "deliverable", "catch_all"):
                                        c["email"] = alt
                                        c["email_verification_status"] = alt_ver["status"]
                                        c["email_verified_at"] = alt_ver["verified_at"]
                                        break

            qualifications: List[Dict[str, Any]] = []
            local_imports: List[Dict[str, Any]] = []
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
                if contact and str(contact.get("email_verification_status") or "").lower() == "invalid":
                    qual["status"] = "DISQUALIFIED"
                    qual["explanation"] = f"Email verified as invalid ({contact.get('email')}); skipped."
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
                    local_imports.append({
                        "idempotency_key": idem,
                        "email": contact["email"],
                        "company_domain": dom,
                        "transfer": transfer,
                    })

            sanitized_profile = {k: v for k, v in profile.items() if k != "raw_html_by_type"}
            return {
                "company": raw_company,
                "profile": sanitized_profile,
                "signals": signals,
                "contacts": contacts,
                "qualifications": qualifications,
            }, local_imports

    processed = await asyncio.gather(*(_process_company(rc) for rc in (discovery_res.get("companies") or [])))
    for comp_entry, local_imp in processed:
        if comp_entry is not None:
            companies_out.append(comp_entry)
        if local_imp:
            imports_out.extend(local_imp)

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
