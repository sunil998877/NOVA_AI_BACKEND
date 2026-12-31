import ipaddress
import re
import socket
from urllib.parse import urljoin, urlparse
import httpx

MAX_HTML_BYTES = 2 * 1024 * 1024
USER_AGENT = "NovaProspectingBot/1.0 (+public business discovery)"

PUBLIC_FREE_DOMAINS = frozenset({
    "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "hotmail.com",
    "outlook.com", "live.com", "msn.com", "aol.com", "icloud.com", "me.com",
    "proton.me", "protonmail.com", "zoho.com", "yandex.com", "gmx.com",
})

PLACEHOLDER_DOMAINS = frozenset({
    "example.com", "example.net", "example.org", "example.edu",
    "test.com", "invalid.com", "localhost.com", "domain.com",
})

CHALLENGE_MARKERS = (
    "cf-chl-",
    "cf_chl_opt",
    "px-captcha",
    "_incapsula_resource",
    "incapsula incident id",
    "sucuri website firewall",
    "/.well-known/sgcaptcha",
    "unusual traffic",
)

CHALLENGE_TITLES = (
    "just a moment",
    "attention required",
    "access denied",
    "are you a robot",
    "verify you are human",
    "human verification",
    "ddos protection",
)


def normalize_domain(url_or_domain: str) -> str:
    raw = str(url_or_domain or "").strip().lower()
    if not raw:
        return ""
    if "://" not in raw:
        raw = "http://" + raw
    try:
        host = (urlparse(raw).hostname or "").strip(".")
    except ValueError:
        return ""
    if host.startswith("www."):
        host = host[4:]
    if not host or "." not in host or host in PLACEHOLDER_DOMAINS:
        return ""
    return host


def normalize_website_url(url_or_domain: str) -> str:
    raw = str(url_or_domain or "").strip()
    if not raw:
        return ""
    if "://" not in raw:
        raw = "https://" + raw
    try:
        parsed = urlparse(raw)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return ""
        return f"{parsed.scheme}://{parsed.netloc}{parsed.path or ''}"
    except ValueError:
        return ""


DNS64_WELL_KNOWN_NET = ipaddress.ip_network("64:ff9b::/96")


def is_blocked_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return True
    if isinstance(ip, ipaddress.IPv6Address) and ip in DNS64_WELL_KNOWN_NET:
        ip = ipaddress.IPv4Address(ip.packed[-4:])
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def validate_public_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except Exception:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = parsed.hostname or ""
    if not host or host in ("localhost", "metadata.google.internal"):
        return False
    if parsed.port and parsed.port not in (80, 443):
        return False
    try:
        ipaddress.ip_address(host)
        return not is_blocked_ip(host)
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        return False
    if not infos:
        return False
    for info in infos:
        addr = info[4][0]
        if is_blocked_ip(addr):
            return False
    return True


def looks_like_challenge(html: str, status_code: int = 200) -> bool:
    if status_code in (403, 429, 503):
        low = (html or "").lower()
        if any(marker in low for marker in CHALLENGE_MARKERS):
            return True
    low = (html or "").lower()
    if any(marker in low for marker in CHALLENGE_MARKERS):
        return True
    title_match = re.search(r"(?is)<title[^>]*>(.*?)</title>", low)
    if title_match:
        title = re.sub(r"\s+", " ", title_match.group(1)).strip()
        if any(t in title for t in CHALLENGE_TITLES):
            return True
    return False


MAX_REDIRECTS = 5
REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})


async def safe_fetch_text(
    client: httpx.AsyncClient,
    url: str,
    *,
    max_bytes: int = MAX_HTML_BYTES,
    headers: dict | None = None,
    max_redirects: int = MAX_REDIRECTS,
) -> tuple[int, str, str]:
    current_url = url
    if not validate_public_url(current_url):
        return 0, "", current_url
    req_headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    }
    if headers:
        req_headers.update(headers)

    resp: httpx.Response | None = None
    for _ in range(max(0, int(max_redirects)) + 1):
        try:
            resp = await client.get(current_url, headers=req_headers, follow_redirects=False)
        except httpx.HTTPError:
            return 0, "", current_url

        if resp.status_code in REDIRECT_STATUSES:
            location = (resp.headers.get("location") or "").strip()
            if not location:
                return resp.status_code, "", str(resp.url)
            next_url = urljoin(str(resp.url), location)
            if not validate_public_url(next_url):
                return 0, "", next_url
            current_url = next_url
            continue
        break
    else:
        return 0, "", current_url

    if resp is None:
        return 0, "", current_url
    final_url = str(resp.url)
    if not validate_public_url(final_url):
        return 0, "", final_url
    content = resp.content[:max_bytes]
    text = content.decode(resp.encoding or "utf-8", errors="replace")
    if looks_like_challenge(text, resp.status_code):
        return resp.status_code, "", final_url
    return resp.status_code, text, final_url


def same_site_url(base_url: str, href: str) -> str:
    if not href:
        return ""
    try:
        joined = urljoin(base_url, href)
        base_host = normalize_domain(base_url)
        target_host = normalize_domain(joined)
        if not base_host or base_host != target_host:
            return ""
        parsed = urlparse(joined)
        if parsed.scheme not in ("http", "https"):
            return ""
        return f"{parsed.scheme}://{parsed.netloc}{parsed.path or '/'}"
    except ValueError:
        return ""
