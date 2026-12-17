import asyncio
import base64
import logging
import re
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Dict, List
import httpx
from .http_safety import PUBLIC_FREE_DOMAINS, normalize_domain, normalize_website_url

logger = logging.getLogger("nova.prospecting.discovery")

JUNK_DOMAIN_PATTERNS = tuple(
    re.compile(p, re.IGNORECASE)
    for p in (
        r"(^|\.)(yelp|yellowpages|superpages|manta|bbb|angi|angieslist|homeadvisor)\.",
        r"(^|\.)(facebook|instagram|twitter|x|linkedin|youtube|tiktok|pinterest)\.",
        r"(^|\.)(indeed|glassdoor|ziprecruiter|craigslist|zillow|realtor|ambitionbox)\.",
        r"(^|\.)(indiamart|justdial|tradeindia|sulekha|urbanpro)\.",
        r"(^|\.)(wikipedia|reddit|quora|medium|substack|forbes|bloomberg|reuters)\.",
        r"(^|\.)(crunchbase|techcrunch|wellfound|tracxn|pitchbook|zoominfo|apollo|rocketreach|owler|getlatka)\.",
        r"(^|\.)(clutch|goodfirms|g2|capterra|trustpilot|beststartup|thecompanycheck|tofler|zaubacorp|f6s|builtin)\.",
        r"(^|\.)(aninews|economictimes|yourstory|inc42|entrackr|statista|ibef)\.",
        r"(^|\.)(google|bing|yahoo|duckduckgo|apple|microsoft)\.",
        r"\.(gov|edu|mil)$",
    )
)

OSM_TAG_MAP = {
    "software": ["office=it", "office=company"],
    "saas": ["office=it", "office=company"],
    "it": ["office=it"],
    "marketing": ["office=advertising_agency", "office=marketing"],
    "agency": ["office=advertising_agency", "office=consulting"],
    "consulting": ["office=consulting"],
    "accounting": ["office=accountant"],
    "legal": ["office=lawyer"],
    "law": ["office=lawyer"],
    "dental": ["amenity=dentist"],
    "clinic": ["amenity=clinic"],
    "healthcare": ["amenity=clinic", "healthcare=centre"],
    "roof": ["craft=roofer", "shop=roofing"],
    "plumb": ["craft=plumber"],
    "hvac": ["craft=hvac"],
    "electric": ["craft=electrician"],
    "real estate": ["office=estate_agent"],
    "logistics": ["office=logistics", "office=transport"],
    "restaurant": ["amenity=restaurant"],
    "retail": ["shop=general", "shop=supermarket"],
    "edtech": ["amenity=school", "amenity=training", "office=educational_institution"],
    "education": ["amenity=school", "amenity=training", "office=educational_institution"],
    "training": ["amenity=training"],
}


def is_junk_company(domain: str, name: str = "", excluded_companies: List[str] | None = None) -> bool:
    if domain:
        if domain in PUBLIC_FREE_DOMAINS:
            return True
        if any(p.search(domain) for p in JUNK_DOMAIN_PATTERNS):
            return True
    low_name = (name or "").strip().lower()
    if low_name:
        if re.search(r"^\s*(?:the\s+)?(?:top|best)?\s*\d+\b", low_name):
            return True
        if re.search(r"\b(directory|listings?|list of|companies in)\b", low_name):
            return True
    for excluded in excluded_companies or []:
        ex = str(excluded or "").strip().lower()
        if not ex:
            continue
        if (domain and (domain == ex or ex in domain)) or (low_name and ex in low_name):
            return True
    return False


@dataclass
class DiscoveredCompanyRecord:
    name: str
    domain: str = ""
    website: str = ""
    industry: str = ""
    country: str = ""
    city: str = ""
    region: str = ""
    company_size: str = ""
    company_type: str = ""
    phone: str = ""
    source: str = ""
    source_url: str = ""
    external_id: str = ""
    discovery_evidence: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "domain": self.domain,
            "website": self.website,
            "industry": self.industry,
            "country": self.country,
            "city": self.city,
            "region": self.region,
            "company_size": self.company_size,
            "company_type": self.company_type,
            "phone": self.phone,
            "source": self.source,
            "source_url": self.source_url,
            "external_id": self.external_id,
            "discovery_evidence": self.discovery_evidence,
        }


class DiscoveryProvider(ABC):
    key: str = "base"

    @abstractmethod
    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        raise NotImplementedError

    @abstractmethod
    async def discover(
        self,
        client: httpx.AsyncClient,
        *,
        industry: str,
        location: str,
        country: str,
        keywords: List[str],
        limit: int,
        secrets: Dict[str, str],
        settings: Dict[str, Any],
    ) -> List[DiscoveredCompanyRecord]:
        raise NotImplementedError


async def geocode_place(client: httpx.AsyncClient, place: str) -> tuple[float, float] | None:
    if not place:
        return None
    try:
        resp = await client.get(
            "https://nominatim.openstreetmap.org/search",
            params={"q": place, "format": "json", "limit": 1},
            headers={"User-Agent": "NovaProspecting/1.0 (https://github.com/sunil998877/NOVA_AI_BACKEND)"},
        )
        if resp.status_code != 200:
            return None
        items = resp.json()
        if isinstance(items, list) and items:
            return float(items[0]["lat"]), float(items[0]["lon"])
    except Exception:
        return None
    return None


class OpenStreetMapProvider(DiscoveryProvider):
    key = "osm"
    ENDPOINTS = (
        "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
        "https://overpass-api.de/api/interpreter",
        "https://overpass.osm.ch/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
    )

    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        return True

    def _resolve_tags(self, industry: str, keywords: List[str]) -> List[str]:
        terms = [industry] + list(keywords or [])
        tags: List[str] = []
        for term in terms:
            low = str(term or "").lower()
            for needle, mapped in OSM_TAG_MAP.items():
                if needle in low:
                    for t in mapped:
                        if t not in tags:
                            tags.append(t)
        if not tags:
            tags = ["office=company", "office=it"]
        return tags[:4]

    async def _query_overpass(
        self,
        client: httpx.AsyncClient,
        lat: float,
        lon: float,
        radius_m: int,
        tags: List[str],
        limit: int,
    ) -> Dict[str, Any] | None:
        clauses = "".join(
            f'node["{t.split("=")[0]}"="{t.split("=")[1]}"](around:{radius_m},{lat},{lon});'
            f'way["{t.split("=")[0]}"="{t.split("=")[1]}"](around:{radius_m},{lat},{lon});'
            for t in tags
        )
        query_body = f"[out:json][timeout:30];({clauses});out center {min(max(limit * 4, 40), 100)};"
        for endpoint in self.ENDPOINTS:
            try:
                resp = await client.post(
                    endpoint,
                    content=query_body.encode("utf-8"),
                    headers={"User-Agent": "NovaProspecting/1.0"},
                    timeout=35.0,
                )
                if resp.status_code == 200:
                    parsed = resp.json()
                    if isinstance(parsed, dict) and isinstance(parsed.get("elements"), list):
                        return parsed
            except Exception:
                await asyncio.sleep(0.8)
                continue
        return None

    async def discover(
        self,
        client: httpx.AsyncClient,
        *,
        industry: str,
        location: str,
        country: str,
        keywords: List[str],
        limit: int,
        secrets: Dict[str, str],
        settings: Dict[str, Any],
    ) -> List[DiscoveredCompanyRecord]:
        candidate_places: List[str] = []
        primary_place = ", ".join(p for p in [location, country] if p)
        if primary_place:
            candidate_places.append(primary_place)
        if location and location not in candidate_places:
            candidate_places.append(location)
        if country and country not in candidate_places:
            candidate_places.append(country)
        if not candidate_places:
            candidate_places.append("Austin, USA")

        radius_m = int(float(settings.get("radius_km", 50)) * 1000)
        tags = self._resolve_tags(industry, keywords)

        data = None
        used_place = candidate_places[0]
        had_response = False
        for place in candidate_places:
            coords = await geocode_place(client, place)
            if not coords:
                continue
            lat, lon = coords
            parsed = await self._query_overpass(client, lat, lon, radius_m, tags, limit)
            if parsed is not None:
                had_response = True
                used_place = place
                data = parsed
                if parsed.get("elements"):
                    break

        if not had_response:
            raise RuntimeError("overpass_unavailable")
        if not data or not data.get("elements"):
            return []

        raw_records: List[tuple[int, DiscoveredCompanyRecord]] = []
        for el in data.get("elements") or []:
            el_tags = el.get("tags") or {}
            name = str(el_tags.get("name") or "").strip()
            if not name:
                continue
            raw_site = el_tags.get("website") or el_tags.get("contact:website") or ""
            website = normalize_website_url(raw_site)
            domain = normalize_domain(website)
            city = str(el_tags.get("addr:city") or location or "").strip()
            region = str(el_tags.get("addr:state") or "").strip()
            c_country = str(el_tags.get("addr:country") or country or "").strip()
            phone = str(el_tags.get("phone") or el_tags.get("contact:phone") or "").strip()
            ext_id = f"osm:{el.get('type')}/{el.get('id')}"
            src_url = f"https://www.openstreetmap.org/{el.get('type')}/{el.get('id')}"
            rec = DiscoveredCompanyRecord(
                name=name,
                domain=domain,
                website=website,
                industry=industry or el_tags.get("office") or el_tags.get("craft") or "",
                country=c_country,
                city=city,
                region=region,
                phone=phone,
                source="osm",
                source_url=src_url,
                external_id=ext_id,
                discovery_evidence={"query_place": used_place, "osm_tags": el_tags},
            )
            raw_records.append((0 if website else 1, rec))

        raw_records.sort(key=lambda item: item[0])
        return [rec for _, rec in raw_records[:limit]]


class SerperProvider(DiscoveryProvider):
    key = "serper"

    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        return bool((secrets or {}).get("api_key"))

    async def discover(
        self,
        client: httpx.AsyncClient,
        *,
        industry: str,
        location: str,
        country: str,
        keywords: List[str],
        limit: int,
        secrets: Dict[str, str],
        settings: Dict[str, Any],
    ) -> List[DiscoveredCompanyRecord]:
        api_key = (secrets or {}).get("api_key", "").strip()
        if not api_key:
            return []
        parts = [industry] + (keywords[:2] if keywords else []) + [location, country]
        q = " ".join(str(p).strip() for p in parts if str(p or "").strip())
        if not q:
            return []
        resp = await client.post(
            "https://google.serper.dev/search",
            headers={"X-API-KEY": api_key, "Content-Type": "application/json"},
            json={"q": q, "num": min(max(limit * 2, 10), 20)},
        )
        if resp.status_code != 200:
            return []
        data = resp.json()
        out: List[DiscoveredCompanyRecord] = []
        for item in data.get("organic") or []:
            link = str(item.get("link") or "")
            domain = normalize_domain(link)
            if not domain:
                continue
            title = str(item.get("title") or domain).split("|")[0].split(" - ")[0].strip()
            out.append(
                DiscoveredCompanyRecord(
                    name=title or domain,
                    domain=domain,
                    website=normalize_website_url(link),
                    industry=industry,
                    country=country,
                    city=location,
                    source="serper",
                    source_url=link,
                    discovery_evidence={"query": q, "rank": item.get("position"), "snippet": item.get("snippet", "")},
                )
            )
        return out


class TinyFishProvider(DiscoveryProvider):
    key = "tinyfish"

    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        return bool((secrets or {}).get("api_key"))

    async def discover(
        self,
        client: httpx.AsyncClient,
        *,
        industry: str,
        location: str,
        country: str,
        keywords: List[str],
        limit: int,
        secrets: Dict[str, str],
        settings: Dict[str, Any],
    ) -> List[DiscoveredCompanyRecord]:
        api_key = (secrets or {}).get("api_key", "").strip()
        if not api_key:
            return []
        q = " ".join(str(p).strip() for p in [industry, location, country] + keywords[:2] if str(p or "").strip())
        resp = await client.get(
            "https://api.search.tinyfish.ai",
            headers={"X-API-Key": api_key, "Accept": "application/json"},
            params={"query": q, "page": 0},
        )
        if resp.status_code != 200:
            return []
        items = (resp.json() or {}).get("results") or []
        out: List[DiscoveredCompanyRecord] = []
        for item in items[:limit]:
            link = str(item.get("url") or "")
            domain = normalize_domain(link)
            if not domain:
                continue
            title = str(item.get("title") or domain).split("|")[0].split(" - ")[0].strip()
            out.append(
                DiscoveredCompanyRecord(
                    name=title or domain,
                    domain=domain,
                    website=normalize_website_url(link),
                    industry=industry,
                    country=country,
                    city=location,
                    source="tinyfish",
                    source_url=link,
                    discovery_evidence={"query": q, "snippet": item.get("snippet", "")},
                )
            )
        return out


class DataForSEOProvider(DiscoveryProvider):
    key = "dataforseo"

    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        return bool((secrets or {}).get("login") and (secrets or {}).get("password"))

    async def discover(
        self,
        client: httpx.AsyncClient,
        *,
        industry: str,
        location: str,
        country: str,
        keywords: List[str],
        limit: int,
        secrets: Dict[str, str],
        settings: Dict[str, Any],
    ) -> List[DiscoveredCompanyRecord]:
        login = (secrets or {}).get("login", "").strip()
        password = (secrets or {}).get("password", "").strip()
        if not login or not password:
            return []
        token = base64.b64encode(f"{login}:{password}".encode("utf-8")).decode("ascii")
        q = " ".join(str(p).strip() for p in [industry, location, country] if str(p or "").strip())
        resp = await client.post(
            "https://api.dataforseo.com/v3/serp/google/organic/live/regular",
            headers={"Authorization": f"Basic {token}", "Content-Type": "application/json"},
            json=[{"keyword": q, "location_name": country or "United States", "language_name": "English", "depth": min(limit, 30)}],
        )
        if resp.status_code != 200:
            return []
        tasks = (resp.json() or {}).get("tasks") or []
        items = (((tasks[0] if tasks else {}).get("result") or [{}])[0]).get("items") or []
        out: List[DiscoveredCompanyRecord] = []
        for item in items:
            if item.get("type") != "organic":
                continue
            link = str(item.get("url") or "")
            domain = normalize_domain(link)
            if not domain:
                continue
            title = str(item.get("title") or domain).split("|")[0].split(" - ")[0].strip()
            out.append(
                DiscoveredCompanyRecord(
                    name=title or domain,
                    domain=domain,
                    website=normalize_website_url(link),
                    industry=industry,
                    country=country,
                    city=location,
                    source="dataforseo",
                    source_url=link,
                    discovery_evidence={"query": q, "rank": item.get("rank_absolute")},
                )
            )
            if len(out) >= limit:
                break
        return out


class ApolloDiscoveryProvider(DiscoveryProvider):
    key = "apollo"

    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        return bool((secrets or {}).get("api_key"))

    async def discover(
        self,
        client: httpx.AsyncClient,
        *,
        industry: str,
        location: str,
        country: str,
        keywords: List[str],
        limit: int,
        secrets: Dict[str, str],
        settings: Dict[str, Any],
    ) -> List[DiscoveredCompanyRecord]:
        api_key = (secrets or {}).get("api_key", "").strip()
        if not api_key:
            return []
        resp = await client.post(
            "https://api.apollo.io/v1/mixed_companies/search",
            headers={"X-Api-Key": api_key, "Content-Type": "application/json"},
            json={
                "q_organization_keyword_tags": [t for t in [industry, *keywords] if t],
                "organization_locations": [p for p in [location, country] if p],
                "page": 1,
                "per_page": min(max(limit, 1), 25),
            },
        )
        if resp.status_code != 200:
            return []
        orgs = (resp.json() or {}).get("organizations") or []
        out: List[DiscoveredCompanyRecord] = []
        for org in orgs:
            website = normalize_website_url(org.get("website_url") or org.get("primary_domain") or "")
            domain = normalize_domain(website or org.get("primary_domain") or "")
            name = str(org.get("name") or "").strip()
            if not name:
                continue
            out.append(
                DiscoveredCompanyRecord(
                    name=name,
                    domain=domain,
                    website=website,
                    industry=str(org.get("industry") or industry or ""),
                    country=str(org.get("country") or country or ""),
                    city=str(org.get("city") or location or ""),
                    company_size=str(org.get("estimated_num_employees") or ""),
                    phone=str(org.get("phone") or ""),
                    source="apollo",
                    source_url=str(org.get("linkedin_url") or website or ""),
                    external_id=f"apollo:{org.get('id')}" if org.get("id") else "",
                    discovery_evidence={"apollo_id": org.get("id")},
                )
            )
        return out


class TavilyDiscoveryProvider(DiscoveryProvider):
    key = "tavily"

    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        return bool((secrets or {}).get("api_key"))

    async def discover(
        self,
        client: httpx.AsyncClient,
        *,
        industry: str,
        location: str,
        country: str,
        keywords: List[str],
        limit: int,
        secrets: Dict[str, str],
        settings: Dict[str, Any],
    ) -> List[DiscoveredCompanyRecord]:
        api_key = (secrets or {}).get("api_key", "").strip()
        if not api_key:
            return []
        parts = [industry] + (keywords[:2] if keywords else []) + [location, country, "official website"]
        q = " ".join(str(p).strip() for p in parts if str(p or "").strip())
        if not q:
            return []
        resp = await client.post(
            "https://api.tavily.com/search",
            json={
                "api_key": api_key,
                "query": q,
                "search_depth": "basic",
                "max_results": min(max(limit * 2, 5), 15),
                "exclude_domains": [
                    "linkedin.com", "facebook.com", "instagram.com", "youtube.com",
                    "wikipedia.org", "crunchbase.com", "tracxn.com", "clutch.co",
                    "goodfirms.co", "g2.com", "glassdoor.com", "ambitionbox.com",
                    "tofler.in", "zaubacorp.com", "beststartup.in", "thecompanycheck.com",
                    "getlatka.com", "aninews.in", "yourstory.com", "inc42.com",
                ],
            },
        )
        if resp.status_code != 200:
            return []
        out: List[DiscoveredCompanyRecord] = []
        for item in (resp.json() or {}).get("results") or []:
            link = str(item.get("url") or "")
            domain = normalize_domain(link)
            if not domain:
                continue
            title = str(item.get("title") or domain).split("|")[0].split(" - ")[0].strip()
            out.append(
                DiscoveredCompanyRecord(
                    name=title or domain,
                    domain=domain,
                    website=normalize_website_url(f"https://{domain}"),
                    industry=industry,
                    country=country,
                    city=location,
                    source="tavily",
                    source_url=link,
                    discovery_evidence={"query": q, "snippet": str(item.get("content") or "")[:300]},
                )
            )
        return out


class DirectoryDiscoveryProvider(DiscoveryProvider):
    key = "business_directory"

    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        return bool((settings or {}).get("seed_companies"))

    async def discover(
        self,
        client: httpx.AsyncClient,
        *,
        industry: str,
        location: str,
        country: str,
        keywords: List[str],
        limit: int,
        secrets: Dict[str, str],
        settings: Dict[str, Any],
    ) -> List[DiscoveredCompanyRecord]:
        seeds = (settings or {}).get("seed_companies") or []
        out: List[DiscoveredCompanyRecord] = []
        for entry in seeds[:limit]:
            if not isinstance(entry, dict):
                continue
            website = normalize_website_url(entry.get("website") or entry.get("domain") or "")
            domain = normalize_domain(website)
            name = str(entry.get("name") or domain or "").strip()
            if not name:
                continue
            out.append(
                DiscoveredCompanyRecord(
                    name=name,
                    domain=domain,
                    website=website,
                    industry=str(entry.get("industry") or industry or ""),
                    country=str(entry.get("country") or country or ""),
                    city=str(entry.get("city") or location or ""),
                    company_size=str(entry.get("company_size") or ""),
                    source="business_directory",
                    source_url=str(entry.get("source_url") or website),
                    discovery_evidence={"directory_entry": True},
                )
            )
        return out


DISCOVERY_PROVIDERS: Dict[str, DiscoveryProvider] = {
    "osm": OpenStreetMapProvider(),
    "serper": SerperProvider(),
    "tavily": TavilyDiscoveryProvider(),
    "tinyfish": TinyFishProvider(),
    "dataforseo": DataForSEOProvider(),
    "apollo": ApolloDiscoveryProvider(),
    "business_directory": DirectoryDiscoveryProvider(),
}


async def discover_companies(
    *,
    industries: List[str],
    countries: List[str],
    regions: List[str],
    keywords: List[str],
    excluded_industries: List[str],
    excluded_companies: List[str],
    providers: List[str],
    provider_secrets: Dict[str, Dict[str, str]],
    provider_settings: Dict[str, Dict[str, Any]],
    limit: int = 10,
) -> Dict[str, Any]:
    chosen_providers = [p for p in (providers or ["osm"]) if p in DISCOVERY_PROVIDERS]
    if not chosen_providers:
        chosen_providers = ["osm"]

    industries_list = [i for i in industries if i] or [""]
    locations_list = [r for r in regions if r] or [""]
    countries_list = [c for c in countries if c] or [""]
    excluded_ind_set = {i.strip().lower() for i in excluded_industries if i}

    seen_domains: set[str] = set()
    seen_external_ids: set[str] = set()
    seen_names: set[str] = set()
    collected: List[Dict[str, Any]] = []
    errors: List[str] = []

    async with httpx.AsyncClient(timeout=20.0) as client:
        for provider_key in chosen_providers:
            provider = DISCOVERY_PROVIDERS[provider_key]
            secrets = provider_secrets.get(provider_key, {})
            settings = provider_settings.get(provider_key, {})
            if not provider.is_available(secrets, settings):
                continue
            max_queries = 6
            queries_run = 0
            consecutive_empty = 0
            stop_provider = False
            for industry in industries_list:
                if stop_provider or len(collected) >= limit:
                    break
                if industry.strip().lower() in excluded_ind_set:
                    continue
                for country in countries_list:
                    if stop_provider or len(collected) >= limit:
                        break
                    for loc in locations_list:
                        if stop_provider or len(collected) >= limit:
                            break
                        if queries_run >= max_queries:
                            stop_provider = True
                            break
                        queries_run += 1
                        try:
                            batch = await provider.discover(
                                client,
                                industry=industry,
                                location=loc,
                                country=country,
                                keywords=keywords,
                                limit=max(limit - len(collected), 1),
                                secrets=secrets,
                                settings=settings,
                            )
                        except Exception as exc:
                            errors.append(f"{provider_key}: {type(exc).__name__}")
                            consecutive_empty += 1
                            if consecutive_empty >= 2:
                                stop_provider = True
                            continue
                        if not batch:
                            consecutive_empty += 1
                            if consecutive_empty >= 2:
                                stop_provider = True
                            continue
                        consecutive_empty = 0
                        for item in batch:
                            if is_junk_company(item.domain, item.name, excluded_companies):
                                continue
                            if item.industry and item.industry.strip().lower() in excluded_ind_set:
                                continue
                            if item.domain and item.domain in seen_domains:
                                continue
                            if item.external_id and item.external_id in seen_external_ids:
                                continue
                            name_key = f"{item.name.strip().lower()}|{item.city.strip().lower()}"
                            if not item.domain and name_key in seen_names:
                                continue
                            if item.domain:
                                seen_domains.add(item.domain)
                            if item.external_id:
                                seen_external_ids.add(item.external_id)
                            seen_names.add(name_key)
                            collected.append(item.to_dict())
                            if len(collected) >= limit:
                                break

    return {"companies": collected, "errors": errors}
