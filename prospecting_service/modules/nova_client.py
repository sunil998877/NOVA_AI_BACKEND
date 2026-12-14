import asyncio
import hashlib
from typing import Any, Dict, Optional
import httpx


def build_idempotency_key(organization_id: int, campaign_id: int, email: str, company_domain: str) -> str:
    raw = f"{organization_id}:{campaign_id}:{(email or '').lower().strip()}:{(company_domain or '').lower().strip()}"
    return f"prosp_{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:24]}"


def build_nova_lead_payload(
    *,
    campaign_id: int,
    company: Dict[str, Any],
    contact: Dict[str, Any],
    signals: list[Dict[str, Any]],
    qualification: Dict[str, Any],
    profile: Dict[str, Any] | None = None,
    outreach_config: Dict[str, Any] | None = None,
) -> Dict[str, Any]:
    email = str(contact.get("email") or "").strip().lower()
    v_status = str(contact.get("email_verification_status") or "unknown").lower()
    full_name = str(contact.get("full_name") or f"{contact.get('first_name', '')} {contact.get('last_name', '')}").strip()
    phone = str(contact.get("phone") or company.get("phone") or "").strip()

    channels = (outreach_config or {}).get("channels") or {}
    email_consent_status = "UNKNOWN"
    if channels.get("email", {}).get("enabled") and v_status in ("verified", "deliverable"):
        email_consent_status = "UNKNOWN"

    return {
        "source": "SELLBIRD_PROSPECTING",
        "campaignId": str(campaign_id),
        "externalId": f"prosp:{campaign_id}:{company.get('domain') or company.get('external_id') or company.get('name')}:{email}",
        "email": email,
        "name": full_name,
        "firstName": contact.get("first_name") or "",
        "lastName": contact.get("last_name") or "",
        "company": company.get("name") or "",
        "phone": phone or None,
        "priority": max(1, min(int(qualification.get("score") or 50), 100)),
        "tags": ["ai_prospecting", company.get("industry") or "b2b"],
        "emailConsent": {"status": email_consent_status, "source": "api"},
        "voiceConsent": {"status": "UNKNOWN", "source": "api"},
        "whatsappConsent": {"status": "UNKNOWN", "source": "api"},
        "segmentAttributes": {
            "industry": company.get("industry") or "",
            "country": company.get("country") or "",
            "companySize": company.get("company_size") or "",
            "jobTitle": contact.get("job_title") or "",
        },
        "metadata": {
            "prospecting_source": "sellbird_prospecting",
            "prospecting_campaign_id": campaign_id,
            "company_website": company.get("website") or "",
            "company_domain": company.get("domain") or "",
            "company_industry": company.get("industry") or "",
            "company_country": company.get("country") or "",
            "company_size": company.get("company_size") or "",
            "contact_job_title": contact.get("job_title") or "",
            "contact_profile_url": contact.get("profile_url") or "",
            "email_verification_status": v_status,
            "buying_signals": signals[:10],
            "qualification": {
                "score": qualification.get("score"),
                "status": qualification.get("status"),
                "explanation": qualification.get("explanation"),
                "factor_scores": qualification.get("factor_scores"),
            },
            "prospecting_profile_summary": (profile or {}).get("summary") or "",
            "prospecting_technologies": (profile or {}).get("technologies") or [],
        },
    }


async def transfer_lead_to_nova(
    *,
    nova_backend_url: str,
    api_key: str,
    organization_id: int,
    payload: Dict[str, Any],
    idempotency_key: str,
    max_retries: int = 2,
) -> Dict[str, Any]:
    if not api_key:
        return {"ok": False, "status_code": 401, "error": "Missing NOVA API key"}
    base = nova_backend_url.rstrip("/")
    url = f"{base}/api/leads"
    headers = {
        "Content-Type": "application/json",
        "x-api-key": api_key,
        "x-organization-id": str(organization_id),
        "Idempotency-Key": idempotency_key,
    }
    last_err = "request_failed"
    for attempt in range(max_retries + 1):
        if attempt > 0:
            await asyncio.sleep(min(2.0 ** attempt, 6.0))
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(url, headers=headers, json=payload)
            data = {}
            try:
                data = resp.json()
            except Exception:
                data = {}
            if 200 <= resp.status_code < 300:
                return {"ok": True, "status_code": resp.status_code, "data": data}
            if resp.status_code in (400, 401, 403, 409, 413, 422):
                return {"ok": False, "status_code": resp.status_code, "error": data.get("error") or f"HTTP {resp.status_code}", "data": data}
            last_err = f"HTTP {resp.status_code}"
        except Exception as exc:
            last_err = type(exc).__name__
    return {"ok": False, "status_code": 502, "error": last_err}
