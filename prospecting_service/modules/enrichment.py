import asyncio
import re
from typing import Any, Dict, List, Optional
import dns.resolver
import httpx
from .http_safety import normalize_domain

PATTERN_BUILDERS = {
    "{f}.{l}": lambda f, l: f"{f}.{l}",
    "{f}{l}": lambda f, l: f"{f}{l}",
    "{fi}{l}": lambda f, l: f"{f[0]}{l}",
    "{f}": lambda f, l: f"{f}",
    "{fi}.{l}": lambda f, l: f"{f[0]}.{l}",
    "{f}_{l}": lambda f, l: f"{f}_{l}",
}

ROLE_LOCALS = frozenset({
    "info", "office", "contact", "hello", "hi", "team", "admin", "support",
    "help", "sales", "marketing", "careers", "jobs", "hr", "billing", "noreply",
})


def _clean_part(value: str) -> str:
    return re.sub(r"[^a-z]", "", (value or "").lower())


def build_email_address(pattern: str, first_name: str, last_name: str, domain: str) -> str:
    f = _clean_part(first_name)
    l = _clean_part(last_name)
    d = normalize_domain(domain)
    builder = PATTERN_BUILDERS.get(pattern)
    if not f or not l or not d or not builder:
        return ""
    try:
        local = builder(f, l)
    except IndexError:
        return ""
    return f"{local}@{d}" if local else ""


def infer_pattern_from_published(published_emails: List[str], domain: str) -> str:
    d = normalize_domain(domain)
    for addr in published_emails or []:
        addr = str(addr or "").strip().lower()
        if "@" not in addr:
            continue
        local, _, host = addr.partition("@")
        if host != d or local in ROLE_LOCALS or any(ch.isdigit() for ch in local):
            continue
        m = re.fullmatch(r"([a-z]+)([._])([a-z]+)", local)
        if m:
            first, sep, _ = m.groups()
            if sep == "." and len(first) == 1:
                return "{fi}.{l}"
            if sep == ".":
                return "{f}.{l}"
            if sep == "_":
                return "{f}_{l}"
    return ""


async def resolve_mx_host(domain: str) -> Optional[str]:
    d = normalize_domain(domain)
    if not d:
        return None
    loop = asyncio.get_running_loop()
    try:
        answers = await loop.run_in_executor(None, lambda: dns.resolver.resolve(d, "MX"))
        records = sorted(answers, key=lambda r: r.preference)
        return str(records[0].exchange).rstrip(".") if records else None
    except Exception:
        return None


def classify_mx_provider(mx_host: Optional[str]) -> str:
    if not mx_host:
        return "none"
    h = mx_host.lower()
    if "google" in h or "googlemail" in h or "aspmx.l" in h:
        return "google"
    if "outlook" in h or "protection.outlook" in h or "microsoft" in h:
        return "microsoft"
    if any(g in h for g in ("pphosted", "mimecast", "barracuda", "proofpoint")):
        return "gateway"
    return "other"


async def hunter_domain_pattern(domain: str, api_key: str) -> str:
    if not domain or not api_key:
        return ""
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                "https://api.hunter.io/v2/domain-search",
                params={"domain": domain, "limit": 1},
                headers={"X-API-KEY": api_key.strip()},
            )
        if resp.status_code != 200:
            return ""
        raw_pat = str(((resp.json() or {}).get("data") or {}).get("pattern") or "").lower().strip()
        mapping = {
            "{first}.{last}": "{f}.{l}",
            "{first}{last}": "{f}{l}",
            "{f}{last}": "{fi}{l}",
            "{first}": "{f}",
            "{f}.{last}": "{fi}.{l}",
            "{first}_{last}": "{f}_{l}",
        }
        return mapping.get(raw_pat, "")
    except Exception:
        return ""


async def enrich_contacts(
    contacts: List[Dict[str, Any]],
    *,
    domain: str,
    published_emails: List[str] | None = None,
    company_size: str = "",
    company_phone: str = "",
    enrich_phone: bool = False,
    provider_secrets: Dict[str, Dict[str, str]] | None = None,
) -> List[Dict[str, Any]]:
    clean_dom = normalize_domain(domain)
    if not clean_dom:
        return contacts

    mx_host = await resolve_mx_host(clean_dom)
    mx_type = classify_mx_provider(mx_host)

    hunter_key = ((provider_secrets or {}).get("hunter") or {}).get("api_key", "")
    derived_pattern = infer_pattern_from_published(published_emails or [], clean_dom)
    if not derived_pattern and hunter_key:
        derived_pattern = await hunter_domain_pattern(clean_dom, hunter_key)
    if not derived_pattern:
        derived_pattern = "{f}" if str(company_size).strip() in ("1-10", "1-20", "small") else "{f}.{l}"

    enriched: List[Dict[str, Any]] = []
    for c in contacts:
        item = dict(c)
        item["mx_type"] = mx_type
        item["has_mx"] = bool(mx_host)
        if not item.get("email"):
            candidate = build_email_address(
                derived_pattern,
                item.get("first_name", ""),
                item.get("last_name", ""),
                clean_dom,
            )
            if candidate:
                item["email"] = candidate
                item["email_pattern"] = derived_pattern
                item["email_verification_status"] = "unknown"
        if enrich_phone and not item.get("phone") and company_phone:
            item["phone"] = company_phone
            item["phone_status"] = "company_main"
        enriched.append(item)
    return enriched
