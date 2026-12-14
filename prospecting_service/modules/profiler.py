import re
from typing import Any, Dict, List
from urllib.parse import urljoin
import httpx
from bs4 import BeautifulSoup
from .http_safety import normalize_domain, normalize_website_url, safe_fetch_text, same_site_url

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


def extract_page_summary(url: str, page_type: str, html: str) -> Dict[str, Any]:
    soup = BeautifulSoup(html or "", "html.parser")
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
    }


def _find_candidate_links(base_url: str, html: str) -> Dict[str, str]:
    soup = BeautifulSoup(html or "", "html.parser")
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
        }

    pages: List[Dict[str, Any]] = []
    raw_html_by_type: Dict[str, str] = {}
    technologies: set[str] = set()
    ats_boards: List[Dict[str, str]] = []
    published_emails: set[str] = set()

    async with httpx.AsyncClient(timeout=12.0) as client:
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
        home_summary = extract_page_summary(final_home, "home", home_html)
        pages.append(home_summary)
        technologies.update(detect_technologies(home_html))
        ats_boards.extend(detect_ats_boards(home_html))
        published_emails.update(home_summary["emails_found"])

        discovered_links = _find_candidate_links(final_home, home_html)
        fetch_plan: List[tuple[str, str]] = []
        for page_type, fallback_paths in TARGET_PAGE_PATHS:
            target_url = discovered_links.get(page_type) or urljoin(final_home, fallback_paths[0])
            fetch_plan.append((page_type, target_url))

        seen_urls = {final_home.rstrip("/")}
        for page_type, target_url in fetch_plan:
            norm_url = target_url.rstrip("/")
            if norm_url in seen_urls:
                continue
            seen_urls.add(norm_url)
            st, html, resolved_url = await safe_fetch_text(client, target_url)
            if 200 <= st < 400 and html:
                raw_html_by_type[page_type] = html
                summary = extract_page_summary(resolved_url, page_type, html)
                pages.append(summary)
                technologies.update(detect_technologies(html))
                ats_boards.extend(detect_ats_boards(html))
                published_emails.update(summary["emails_found"])

        robots_status, robots_text, _ = await safe_fetch_text(client, urljoin(final_home, "/robots.txt"), max_bytes=200_000)
        sitemap_status, sitemap_text, _ = await safe_fetch_text(client, urljoin(final_home, "/sitemap.xml"), max_bytes=500_000)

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
        "has_schema_markup": has_schema_markup,
        "sitemap_page_count": sitemap_urls,
        "blocks_ai_crawlers": blocks_ai,
    }
