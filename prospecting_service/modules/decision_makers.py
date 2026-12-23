import json
import re
from typing import Any, Dict, List
import httpx
from bs4 import BeautifulSoup
from bs4.builder import ParserRejectedMarkup
from .http_safety import normalize_domain


def _safe_soup(html: str) -> BeautifulSoup:
    try:
        return BeautifulSoup(html or "", "html.parser")
    except (ParserRejectedMarkup, AssertionError, ValueError):
        return BeautifulSoup("", "html.parser")

NON_NAME_WORDS = frozenset({
    "about", "contact", "team", "staff", "leadership", "meet", "welcome", "home",
    "service", "services", "product", "products", "solutions", "company", "inc",
    "llc", "ltd", "corp", "group", "careers", "jobs", "blog", "news", "events",
    "privacy", "policy", "terms", "support", "help", "sales", "marketing",
    "engineering", "operations", "customer", "clients", "reviews", "faq",
    "our", "your", "their", "the", "and", "for", "with", "more", "learn",
})

ROLE_KEYWORDS = (
    "founder", "co-founder", "cofounder", "ceo", "chief executive", "president",
    "owner", "co-owner", "managing director", "director", "head of", "vp",
    "vice president", "cto", "cfo", "coo", "cmo", "cro", "training manager",
    "marketing manager", "operations manager", "general manager", "partner",
)


def _is_valid_person_name(name: str) -> bool:
    cleaned = re.sub(r"\s+", " ", str(name or "")).strip(" ,.-|")
    if not cleaned or len(cleaned) > 50 or "@" in cleaned or any(ch.isdigit() for ch in cleaned):
        return False
    tokens = cleaned.split()
    if not 2 <= len(tokens) <= 4:
        return False
    for tok in tokens:
        bare = tok.strip(".,'")
        if not re.match(r"^[A-Z][a-zA-Z'\-]+$", bare):
            return False
        if bare.lower() in NON_NAME_WORDS:
            return False
    return True


def _looks_like_role(text: str) -> bool:
    low = re.sub(r"\s+", " ", str(text or "")).strip().lower()
    if not low or len(low) > 90:
        return False
    return any(re.search(rf"\b{re.escape(k)}\b", low) for k in ROLE_KEYWORDS)


def _classify_seniority(title: str) -> str:
    low = (title or "").lower()
    if any(k in low for k in ("ceo", "cto", "cfo", "coo", "cmo", "cro", "chief", "founder", "owner", "president")):
        return "c_suite"
    if "vp" in low or "vice president" in low:
        return "vp"
    if "director" in low or "head of" in low:
        return "director"
    if "manager" in low or "lead" in low:
        return "manager"
    return "other"


def _title_score(title: str, target_titles: List[str]) -> float:
    low = (title or "").lower()
    for t in target_titles or []:
        t_low = str(t or "").strip().lower()
        if t_low and t_low in low:
            return 1.0
    if any(k in low for k in ("founder", "ceo", "owner", "president")):
        return 0.85
    if any(k in low for k in ("director", "head of", "vp")):
        return 0.75
    if "manager" in low:
        return 0.65
    return 0.5


def extract_from_jsonld(html: str, source_url: str) -> List[Dict[str, Any]]:
    soup = _safe_soup(html or "")
    results: List[Dict[str, Any]] = []
    for script in soup.find_all("script", attrs={"type": re.compile(r"ld\+json", re.I)}):
        try:
            payload = json.loads(script.string or "{}")
        except Exception:
            continue
        nodes = payload if isinstance(payload, list) else [payload]
        for node in nodes:
            if not isinstance(node, dict):
                continue
            graph = node.get("@graph") if isinstance(node.get("@graph"), list) else [node]
            for item in graph:
                if not isinstance(item, dict):
                    continue
                if str(item.get("@type") or "").lower() == "person":
                    name = str(item.get("name") or "").strip()
                    title = str(item.get("jobTitle") or "").strip()
                    if _is_valid_person_name(name) and _looks_like_role(title):
                        parts = name.split()
                        results.append({
                            "first_name": parts[0],
                            "last_name": " ".join(parts[1:]),
                            "full_name": name,
                            "job_title": title,
                            "seniority": _classify_seniority(title),
                            "profile_url": str(item.get("sameAs") or ""),
                            "phone": str(item.get("telephone") or "").strip(),
                            "source": "schema_org",
                            "source_url": source_url,
                            "confidence": 0.90,
                        })
                for key in ("founder", "founders"):
                    founders = item.get(key)
                    f_list = founders if isinstance(founders, list) else ([founders] if isinstance(founders, dict) else [])
                    for f in f_list:
                        if not isinstance(f, dict):
                            continue
                        name = str(f.get("name") or "").strip()
                        title = str(f.get("jobTitle") or "Founder").strip()
                        if _is_valid_person_name(name):
                            parts = name.split()
                            results.append({
                                "first_name": parts[0],
                                "last_name": " ".join(parts[1:]),
                                "full_name": name,
                                "job_title": title,
                                "seniority": "c_suite",
                                "profile_url": str(f.get("sameAs") or ""),
                                "source": "schema_org",
                                "source_url": source_url,
                                "confidence": 0.90,
                            })
    return results


def extract_from_html_cards(html: str, source_url: str) -> List[Dict[str, Any]]:
    soup = _safe_soup(html or "")
    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    results: List[Dict[str, Any]] = []
    for heading in soup.find_all(["h2", "h3", "h4", "strong", "b"]):
        candidate_name = re.sub(r"\s+", " ", heading.get_text(" ", strip=True)).strip()
        if not _is_valid_person_name(candidate_name):
            continue
        parent = heading.parent
        sibling_text = ""
        nxt = heading.find_next_sibling()
        if nxt:
            sibling_text = re.sub(r"\s+", " ", nxt.get_text(" ", strip=True)).strip()
        elif parent:
            parent_text = re.sub(r"\s+", " ", parent.get_text(" | ", strip=True))
            segments = [s.strip() for s in parent_text.split("|") if s.strip()]
            for idx, seg in enumerate(segments):
                if seg == candidate_name and idx + 1 < len(segments):
                    sibling_text = segments[idx + 1]
                    break
        if _looks_like_role(sibling_text):
            parts = candidate_name.split()
            results.append({
                "first_name": parts[0],
                "last_name": " ".join(parts[1:]),
                "full_name": candidate_name,
                "job_title": sibling_text[:90],
                "seniority": _classify_seniority(sibling_text),
                "profile_url": "",
                "source": "website_team",
                "source_url": source_url,
                "confidence": 0.78,
            })
    return results


async def fetch_hunter_people(domain: str, api_key: str, limit: int = 5) -> List[Dict[str, Any]]:
    if not domain or not api_key:
        return []
    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            resp = await client.get(
                "https://api.hunter.io/v2/domain-search",
                params={"domain": domain, "limit": min(max(limit, 1), 10)},
                headers={"X-API-KEY": api_key.strip()},
            )
        if resp.status_code != 200:
            return []
        emails = ((resp.json() or {}).get("data") or {}).get("emails") or []
    except Exception:
        return []
    out: List[Dict[str, Any]] = []
    for row in emails:
        first = str(row.get("first_name") or "").strip()
        last = str(row.get("last_name") or "").strip()
        title = str(row.get("position") or "").strip()
        if not first or not last or not title:
            continue
        ver_status = str(((row.get("verification") or {}).get("status")) or "").lower()
        out.append({
            "first_name": first,
            "last_name": last,
            "full_name": f"{first} {last}",
            "job_title": title,
            "seniority": str(row.get("seniority") or _classify_seniority(title)),
            "department": str(row.get("department") or ""),
            "profile_url": str(row.get("linkedin") or ""),
            "email": str(row.get("value") or "").strip().lower(),
            "email_verification_status": "verified" if ver_status == "valid" else "unknown",
            "source": "hunter",
            "source_url": f"https://hunter.io/search/{domain}",
            "confidence": float(row.get("confidence") or 70) / 100.0,
        })
    return out


async def discover_decision_makers(
    profile: Dict[str, Any],
    *,
    target_titles: List[str] | None = None,
    max_contacts: int = 3,
    contact_sources: List[str] | None = None,
    provider_secrets: Dict[str, Dict[str, str]] | None = None,
) -> List[Dict[str, Any]]:
    sources = {s.strip().lower() for s in (contact_sources or ["website", "schema", "hunter"])}
    raw_by_type = profile.get("raw_html_by_type") or {}
    pages = profile.get("pages") or []
    url_by_type = {p.get("page_type"): p.get("url") for p in pages if p.get("page_type")}
    domain = normalize_domain(profile.get("domain") or profile.get("website") or "")

    candidates: List[Dict[str, Any]] = []

    if "schema" in sources or "website" in sources:
        for page_type, html in raw_by_type.items():
            src_url = url_by_type.get(page_type, profile.get("website", ""))
            if "schema" in sources:
                candidates.extend(extract_from_jsonld(html, src_url))
            if "website" in sources and page_type in ("team", "about", "home"):
                candidates.extend(extract_from_html_cards(html, src_url))

    hunter_key = ((provider_secrets or {}).get("hunter") or {}).get("api_key", "")
    if "hunter" in sources and hunter_key and domain:
        candidates.extend(await fetch_hunter_people(domain, hunter_key, limit=max_contacts * 2))

    dedup: Dict[str, Dict[str, Any]] = {}
    for person in candidates:
        full_key = re.sub(r"\s+", " ", str(person.get("full_name") or "").strip().lower())
        if not full_key:
            continue
        existing = dedup.get(full_key)
        if not existing or person.get("confidence", 0) > existing.get("confidence", 0):
            dedup[full_key] = person

    ranked = sorted(
        dedup.values(),
        key=lambda p: (_title_score(p.get("job_title", ""), target_titles or []), p.get("confidence", 0)),
        reverse=True,
    )
    return ranked[: max(1, min(int(max_contacts or 3), 10))]
