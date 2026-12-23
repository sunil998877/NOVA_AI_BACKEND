import asyncio
import json
import re
from typing import Any, Dict, List
from urllib.parse import parse_qs, unquote, urljoin, urlparse
import httpx
from bs4 import BeautifulSoup
from bs4.builder import ParserRejectedMarkup
from .http_safety import normalize_domain, normalize_website_url, safe_fetch_text, same_site_url


def _safe_soup(html: str) -> BeautifulSoup:
    raw = html or ""
    try:
        return BeautifulSoup(raw, "html.parser")
    except (ParserRejectedMarkup, AssertionError, ValueError):
        return BeautifulSoup("", "html.parser")

TECH_SIGNATURES: Dict[str, List[str]] = {
    "WordPress": [r"wp-content/", r"wp-includes/"],
    "Shopify": [r"cdn\.shopify\.com", r"myshopify\.com"],
    "Webflow": [r"assets\.website-files\.com", r"data-wf-domain"],
    "Wix": [r"static\.parastorage\.com", r"static\.wixstatic\.com"],
    "Next.js": [r"/_next/static/"],
    "HubSpot": [r"js\.hs-scripts\.com", r"js\.hsforms\.net"],
    "Salesforce": [r"salesforce\.com/embeddedservice", r"force\.com"],
    "Intercom": [r"widget\.intercom\.io"],
    "Zendesk": [r"static\.zdassets\.com"],
    "Stripe": [r"js\.stripe\.com"],
    "Calendly": [r"assets\.calendly\.com"],
    "Google Analytics": [r"googletagmanager\.com/gtag", r"google-analytics\.com"],
    "Google Ads": [r"googleadservices\.com", r"gtag/js\?id=AW-"],
    "Meta Pixel": [r"connect\.facebook\.net/[^\"']*fbevents\.js"],
}

TARGET_PAGE_PATHS = (
    ("about", ("/about", "/about-us", "/company")),
    ("services", ("/services", "/solutions", "/products", "/platform")),
    ("team", ("/team", "/leadership", "/our-team", "/about/team")),
    ("careers", ("/careers", "/jobs", "/join-us", "/hiring")),
    ("contact", ("/contact", "/contact-us")),
)

ATS_LINK_PATTERNS = (
    ("greenhouse", re.compile(r"(?:job-)?boards(?:\.eu)?\.greenhouse\.io/(?:embed/job_board\?for=)?([A-Za-z0-9_-]+)", re.I)),
    ("lever", re.compile(r"jobs\.(?:eu\.)?lever\.co/([A-Za-z0-9_.-]+)", re.I)),
    ("ashby", re.compile(r"jobs\.ashbyhq\.com/([A-Za-z0-9_.-]+)", re.I)),
    ("workable", re.compile(r"apply\.workable\.com/([A-Za-z0-9_-]+)", re.I)),
    ("smartrecruiters", re.compile(r"(?:careers|jobs)\.smartrecruiters\.com/([A-Za-z0-9_-]+)", re.I)),
)

EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")
INTL_PHONE_RE = re.compile(r"(?<!\d)\+\d{1,3}[\s.\-()]*\d[\d\s.\-()]{7,16}\d(?!\d)")
LABELED_PHONE_RE = re.compile(
    r"(?:phone|tel|telephone|mobile|call|whatsapp|contact\s*(?:no|number)?)\s*[:\-]?\s*(\+?\d[\d\s.\-()]{8,17}\d)",
    re.I,
)


def normalize_extracted_phone(raw: str, domain: str = "") -> str:
    cleaned = unquote(str(raw or "")).strip()
    cleaned = re.sub(r"^tel:", "", cleaned, flags=re.I)
    cleaned = re.split(r"(?:ext\.?|extension|#|;)", cleaned, maxsplit=1, flags=re.I)[0].strip()
    has_plus = cleaned.startswith("+") or cleaned.startswith("00")
    digits = re.sub(r"\D", "", cleaned)
    if cleaned.startswith("00") and len(digits) >= 12:
        digits = digits[2:]
    if not (10 <= len(digits) <= 15):
        return ""
    if len(set(digits)) <= 2 or digits in ("1234567890", "0123456789", "9876543210") or re.search(r"(\d)\1{6,}", digits) or digits.endswith(("1234567890", "0123456789", "9876543210")):
        return ""
    if re.match(r"^(19|20)\d{2}(19|20)\d{2}", digits):
        return ""
    is_indian_site = (domain or "").lower().endswith((".in", ".co.in", ".org.in"))
    if has_plus:
        if digits.startswith("91") and len(digits) != 12:
            return ""
        if digits.startswith("1") and len(digits) not in (10, 11):
            return ""
        if len(digits) == 10 and is_indian_site and digits[0] in "6789":
            return f"+91{digits}"
        return f"+{digits}"
    if len(digits) == 12 and digits.startswith("91") and digits[2] in "6789":
        return f"+{digits}"
    if len(digits) == 11 and digits.startswith("0") and digits[1] in "6789" and is_indian_site:
        return f"+91{digits[1:]}"
    if len(digits) == 10 and digits[0] in "6789" and is_indian_site:
        return f"+91{digits}"
    if len(digits) == 11 and digits.startswith("1") and digits[1] in "23456789":
        return f"+{digits}"
    return ""


def extract_phones_from_html(html: str, domain: str = "") -> List[str]:
    if not html:
        return []
    soup = _safe_soup(html)
    found: List[str] = []
    seen: set[str] = set()

    def _add(candidate: str) -> None:
        norm = normalize_extracted_phone(candidate, domain=domain)
        if norm and norm not in seen:
            seen.add(norm)
            found.append(norm)

    for a in soup.find_all("a", href=True):
        href = str(a.get("href") or "").strip()
        low = href.lower()
        if low.startswith("tel:"):
            _add(href[4:].split("?", 1)[0])
        elif "wa.me/" in low:
            m = re.search(r"wa\.me/(\+?\d{10,15})", href, re.I)
            if m:
                _add(f"+{m.group(1).lstrip('+')}")
        elif "api.whatsapp.com" in low and "phone=" in low:
            qs = parse_qs(urlparse(href).query)
            for p in qs.get("phone", []):
                _add(f"+{str(p).lstrip('+')}")

    for script in soup.find_all("script", attrs={"type": re.compile(r"ld\+json", re.I)}):
        try:
            payload = json.loads(script.string or "{}")
        except Exception:
            continue
        stack = payload if isinstance(payload, list) else [payload]
        while stack:
            item = stack.pop(0)
            if isinstance(item, dict):
                tel = item.get("telephone")
                if isinstance(tel, str):
                    _add(tel)
                elif isinstance(tel, list):
                    for t in tel:
                        if isinstance(t, str):
                            _add(t)
                for val in item.values():
                    if isinstance(val, (dict, list)):
                        stack.append(val)
            elif isinstance(item, list):
                stack.extend(item)

    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    text = re.sub(r"\s+", " ", soup.get_text(" ", strip=True))
    for match in INTL_PHONE_RE.findall(text):
        _add(match)
    for match in LABELED_PHONE_RE.findall(text):
        _add(match)

    return found[:10]


def detect_technologies(html: str) -> List[str]:
    sample = (html or "")[:400_000]
    found = []
    for name, patterns in TECH_SIGNATURES.items():
        if any(re.search(pat, sample, re.IGNORECASE) for pat in patterns):
            found.append(name)
    return sorted(found)


def detect_ats_boards(html: str) -> List[Dict[str, str]]:
    found: List[Dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for provider, pattern in ATS_LINK_PATTERNS:
        for match in pattern.finditer(html or ""):
            slug = match.group(1).strip("/")
            if not slug or slug.lower() in ("embed", "v1", "js", "api"):
                continue
            key = (provider, slug.lower())
            if key in seen:
                continue
            seen.add(key)
            found.append({"provider": provider, "slug": slug})
    return found


def extract_page_summary(url: str, page_type: str, html: str, domain: str = "") -> Dict[str, Any]:
    phones = extract_phones_from_html(html or "", domain=domain)
    soup = _safe_soup(html or "")
    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    title = soup.title.get_text(" ", strip=True) if soup.title else ""
    desc_meta = soup.find("meta", attrs={"name": re.compile(r"^description$", re.I)})
    description = str(desc_meta.get("content") or "").strip() if desc_meta else ""
    headings = [h.get_text(" ", strip=True) for h in soup.find_all(["h1", "h2"])[:12]]
    headings = [h for h in headings if h]
    text = re.sub(r"\s+", " ", soup.get_text(" ", strip=True))
    emails = sorted({e.lower() for e in EMAIL_RE.findall(html or "")})[:20]
    return {
        "url": url,
        "page_type": page_type,
        "title": title[:250],
        "description": description[:500],
        "headings": headings,
        "text_excerpt": text[:4000],
        "emails_found": emails,
        "phones_found": phones,
    }


def _find_candidate_links(base_url: str, html: str) -> Dict[str, str]:
    soup = _safe_soup(html or "")
    links: Dict[str, str] = {}
    for a in soup.find_all("a", href=True):
        href = str(a.get("href") or "").strip()
        target = same_site_url(base_url, href)
        if not target:
            continue
        low = target.lower()
        anchor = a.get_text(" ", strip=True).lower()
        for page_type, paths in TARGET_PAGE_PATHS:
            if page_type in links:
                continue
            if any(low.endswith(p) or f"{p}/" in low for p in paths) or page_type in anchor:
                links[page_type] = target
    return links


async def profile_company_website(website: str, company_name: str = "") -> Dict[str, Any]:
    base_url = normalize_website_url(website)
    domain = normalize_domain(base_url)
    if not base_url or not domain:
        return {
            "status": "FAILED",
            "domain": "",
            "website": website,
            "error": "invalid_website",
            "pages": [],
            "technologies": [],
            "ats_boards": [],
            "published_emails": [],
            "published_phones": [],
            "primary_phone": "",
        }

    pages: List[Dict[str, Any]] = []
    raw_html_by_type: Dict[str, str] = {}
    technologies: set[str] = set()
    ats_boards: List[Dict[str, str]] = []
    published_emails: set[str] = set()

    async with httpx.AsyncClient(timeout=15.0) as client:
        status, home_html, final_home = await safe_fetch_text(client, base_url)
        if status < 200 or status >= 400 or not home_html:
            return {
                "status": "FAILED",
                "domain": domain,
                "website": base_url,
                "error": f"http_{status or 'unreachable'}",
                "pages": [],
                "technologies": [],
                "ats_boards": [],
                "published_emails": [],
            }

        raw_html_by_type["home"] = home_html
        home_summary = extract_page_summary(final_home, "home", home_html, domain=domain)
        pages.append(home_summary)
        technologies.update(detect_technologies(home_html))
        ats_boards.extend(detect_ats_boards(home_html))
        published_emails.update(home_summary["emails_found"])

        discovered_links = _find_candidate_links(final_home, home_html)
        fetch_plan: List[tuple[str, str]] = []
        seen_urls = {final_home.rstrip("/")}
        for page_type, fallback_paths in TARGET_PAGE_PATHS:
            target_url = discovered_links.get(page_type) or urljoin(final_home, fallback_paths[0])
            norm_url = target_url.rstrip("/")
            if norm_url in seen_urls:
                continue
            seen_urls.add(norm_url)
            fetch_plan.append((page_type, target_url))

        async def _fetch_subpage(pt: str, url: str):
            st, html, resolved_url = await safe_fetch_text(client, url)
            return pt, st, html, resolved_url

        sub_results, (robots_status, robots_text, _), (sitemap_status, sitemap_text, _) = await asyncio.gather(
            asyncio.gather(*(_fetch_subpage(pt, url) for pt, url in fetch_plan), return_exceptions=True),
            safe_fetch_text(client, urljoin(final_home, "/robots.txt"), max_bytes=200_000),
            safe_fetch_text(client, urljoin(final_home, "/sitemap.xml"), max_bytes=500_000),
        )

        for item in sub_results:
            if isinstance(item, Exception):
                continue
            page_type, st, html, resolved_url = item
            if 200 <= st < 400 and html:
                raw_html_by_type[page_type] = html
                summary = extract_page_summary(resolved_url, page_type, html, domain=domain)
                pages.append(summary)
                technologies.update(detect_technologies(html))
                ats_boards.extend(detect_ats_boards(html))
                published_emails.update(summary["emails_found"])

    has_schema_markup = any("application/ld+json" in html.lower() for html in raw_html_by_type.values())
    sitemap_urls = len(re.findall(r"<loc>", sitemap_text or "", re.IGNORECASE)) if sitemap_status == 200 else 0
    blocks_ai = False
    if robots_status == 200 and robots_text:
        low_robots = robots_text.lower()
        blocks_ai = any(bot in low_robots and "disallow: /" in low_robots for bot in ("gptbot", "claudebot", "anthropic-ai"))

    dedup_ats = []
    seen_ats = set()
    for board in ats_boards:
        k = (board["provider"], board["slug"].lower())
        if k not in seen_ats:
            seen_ats.add(k)
            dedup_ats.append(board)

    page_priority = {"contact": 0, "home": 1, "about": 2, "team": 3, "services": 4, "careers": 5}
    ordered_phones: List[str] = []
    seen_phones: set[str] = set()
    for p_summary in sorted(pages, key=lambda p: page_priority.get(str(p.get("page_type") or ""), 9)):
        for ph in p_summary.get("phones_found") or []:
            if ph and ph not in seen_phones:
                seen_phones.add(ph)
                ordered_phones.append(ph)

    return {
        "status": "PROFILED",
        "company_name": company_name or home_summary["title"] or domain,
        "domain": domain,
        "website": final_home,
        "summary": home_summary["description"] or home_summary["text_excerpt"][:400],
        "pages": pages,
        "raw_html_by_type": raw_html_by_type,
        "technologies": sorted(technologies),
        "ats_boards": dedup_ats,
        "published_emails": sorted(published_emails),
        "published_phones": ordered_phones,
        "primary_phone": ordered_phones[0] if ordered_phones else "",
        "has_schema_markup": has_schema_markup,
        "sitemap_page_count": sitemap_urls,
        "blocks_ai_crawlers": blocks_ai,
    }
