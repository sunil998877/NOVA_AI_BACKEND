from datetime import datetime, timezone
import random
from typing import Any, Dict, Optional
import aiosmtplib
import httpx
from .enrichment import classify_mx_provider, resolve_mx_host

VALID_STATUSES = ("verified", "deliverable", "risky", "catch_all", "unknown", "invalid")


def _utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


async def verify_via_reoon(email: str, api_key: str) -> Optional[str]:
    if not api_key:
        return None
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(
                "https://emailverifier.reoon.com/api/v1/verify",
                params={"email": email, "key": api_key.strip(), "mode": "power"},
            )
        if resp.status_code != 200:
            return None
        data = resp.json()
        if not isinstance(data, dict) or data.get("error"):
            return None
        status = str(data.get("status") or "").lower().strip()
        if not status or status in ("error", "credit_exhausted", "daily_limit_exceeded"):
            return None
        if data.get("is_catch_all") or status == "catch_all":
            return "catch_all"
        if status in ("safe", "valid"):
            return "verified"
        if status in ("role_account", "inbox_full"):
            return "deliverable" if data.get("is_deliverable") else "risky"
        if status in ("invalid", "disabled", "disposable", "spamtrap"):
            return "invalid"
        if status == "unknown":
            return "unknown"
        return None
    except Exception:
        return None


async def verify_via_zerobounce(email: str, api_key: str) -> Optional[str]:
    if not api_key:
        return None
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(
                "https://api.zerobounce.net/v2/validate",
                params={"email": email, "api_key": api_key.strip()},
            )
        if resp.status_code != 200:
            return None
        data = resp.json()
        if not isinstance(data, dict) or data.get("error"):
            return None
        status = str(data.get("status") or "").lower().strip()
        if not status:
            return None
        sub = str(data.get("sub_status") or "").lower().strip()
        if sub == "catch-all" or status == "catch-all":
            return "catch_all"
        if status == "valid":
            return "verified"
        if status in ("invalid", "spamtrap", "abuse", "do_not_mail"):
            return "invalid"
        if status == "unknown":
            return "unknown"
        return "risky"
    except Exception:
        return None


async def verify_via_hunter(email: str, api_key: str) -> Optional[str]:
    if not api_key:
        return None
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(
                "https://api.hunter.io/v2/email-verifier",
                params={"email": email},
                headers={"X-API-KEY": api_key.strip()},
            )
        if resp.status_code != 200:
            return None
        payload = resp.json() or {}
        if not isinstance(payload, dict) or payload.get("errors"):
            return None
        data = payload.get("data") or {}
        if data.get("accept_all"):
            return "catch_all"
        status = str(data.get("status") or data.get("result") or "").lower().strip()
        if not status:
            return None
        if status in ("valid", "deliverable"):
            return "verified"
        if status in ("invalid", "undeliverable"):
            return "invalid"
        if status == "risky":
            return "risky"
        return "unknown"
    except Exception:
        return None


async def _smtp_rcpt(email: str, mx_host: str) -> Optional[bool]:
    smtp = aiosmtplib.SMTP(hostname=mx_host, port=25, timeout=8)
    try:
        await smtp.connect()
        await smtp.ehlo()
        await smtp.mail("verify@example.com")
        code, _ = await smtp.rcpt(email)
        if code == 250:
            return True
        if code in (550, 551, 553):
            return False
        return None
    except Exception:
        return None
    finally:
        try:
            await smtp.quit()
        except Exception:
            pass


async def verify_email_address(
    email: str,
    *,
    provider_secrets: Dict[str, Dict[str, str]] | None = None,
    allow_smtp_probe: bool = False,
) -> Dict[str, Any]:
    addr = str(email or "").strip().lower()
    if "@" not in addr:
        return {"email": addr, "status": "invalid", "verified_at": None, "mx_type": "none"}

    domain = addr.split("@", 1)[1]
    mx_host = await resolve_mx_host(domain)
    if not mx_host:
        return {"email": addr, "status": "invalid", "verified_at": None, "mx_type": "none"}

    mx_type = classify_mx_provider(mx_host)
    secrets = provider_secrets or {}
    zb_key = (secrets.get("zerobounce") or {}).get("api_key", "")
    reoon_key = (secrets.get("reoon") or {}).get("api_key", "")
    hunter_key = (secrets.get("hunter") or {}).get("api_key", "")

    verdict: Optional[str] = None
    if zb_key:
        verdict = await verify_via_zerobounce(addr, zb_key)
    if verdict is None and reoon_key:
        verdict = await verify_via_reoon(addr, reoon_key)
    if verdict is None and hunter_key:
        verdict = await verify_via_hunter(addr, hunter_key)

    if verdict is None and allow_smtp_probe and mx_type == "other":
        accepted = await _smtp_rcpt(addr, mx_host)
        if accepted is True:
            fake = f"nova-probe-{random.randint(10000, 99999)}@{domain}"
            fake_accepted = await _smtp_rcpt(fake, mx_host)
            verdict = "catch_all" if fake_accepted is True else "deliverable"
        elif accepted is False:
            verdict = "invalid"

    final_status = verdict if verdict in VALID_STATUSES else "unknown"
    return {
        "email": addr,
        "status": final_status,
        "verified_at": _utc_iso() if final_status in ("verified", "deliverable") else None,
        "mx_type": mx_type,
    }
