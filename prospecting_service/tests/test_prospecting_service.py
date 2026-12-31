import asyncio
import json
from typing import Any, Dict
import httpx
from fastapi.testclient import TestClient

from prospecting_service import app as app_module
from prospecting_service.ai.provider_interface import AIProvider, AIResponse
from prospecting_service.ai.runtime import AIRuntime
from prospecting_service.config import ServiceSettings
from prospecting_service.modules.decision_makers import (
    discover_decision_makers,
    extract_from_html_cards,
    extract_from_jsonld,
)
from prospecting_service.modules.discovery import (
    DiscoveredCompanyRecord,
    DiscoveryProvider,
    DISCOVERY_PROVIDERS,
    discover_companies,
    is_junk_company,
)
from prospecting_service.modules.enrichment import enrich_contacts, infer_pattern_from_published
from prospecting_service.modules.http_safety import (
    normalize_domain,
    normalize_website_url,
    safe_fetch_text,
    same_site_url,
    validate_public_url,
)
from prospecting_service.modules.nova_client import build_idempotency_key, transfer_lead_to_nova
from prospecting_service.modules.pipeline import _select_published_fallback_contacts, run_prospecting_pipeline
from prospecting_service.modules.profiler import detect_ats_boards, detect_technologies
from prospecting_service.modules.qualification import qualify_prospect
from prospecting_service.modules.signals import detect_buying_signals
from prospecting_service.modules.verification import verify_email_address
from prospecting_service.schemas import PipelineRunRequest


class FlakyAIProvider(AIProvider):
    name = "flaky_mock"

    def __init__(self, fail_times: int = 1):
        self.calls = 0
        self.fail_times = fail_times

    def is_configured(self) -> bool:
        return True

    async def complete(self, system_prompt: str, user_prompt: str, *, model: str = "", timeout: float = 60.0, expect_json: bool = False) -> AIResponse:
        self.calls += 1
        if self.calls <= self.fail_times:
            return AIResponse(text="", provider=self.name, ok=False, error="transient_503")
        return AIResponse(
            text=json.dumps({"relevance_adjustment": 5, "explanation": "Strong fit", "missing_info": []}),
            provider=self.name,
            model="mock-1",
            ok=True,
        )


class MockTenCompanyProvider(DiscoveryProvider):
    key = "mock_ten"

    def is_available(self, secrets: Dict[str, str], settings: Dict[str, Any]) -> bool:
        return True

    async def discover(self, client, *, industry, location, country, keywords, limit, secrets, settings):
        items = []
        for i in range(1, 13):
            dom = f"acme{i if i <= 10 else 1}.example.org"
            items.append(
                DiscoveredCompanyRecord(
                    name=f"Acme Learning {i}",
                    domain=dom,
                    website=f"https://{dom}",
                    industry=industry or "EdTech",
                    country=country or "USA",
                    city=location or "Austin",
                    company_size="20-100",
                    source="mock_ten",
                    source_url=f"https://{dom}",
                    external_id=f"mock:{i}",
                )
            )
        return items[:limit]


def test_ssrf_and_domain_normalization(monkeypatch):
    assert normalize_domain("https://www.AcmeTech.com/about") == "acmetech.com"
    assert normalize_domain("https://example.com") == ""
    assert validate_public_url("http://127.0.0.1:8080") is False
    assert validate_public_url("http://169.254.169.254/latest") is False
    assert validate_public_url("http://10.0.0.1") is False

    import socket
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))])
    assert validate_public_url("https://www.screener.in/") is True

    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0))])
    assert validate_public_url("https://rebind.example.org/") is False


def test_safe_fetch_text_validates_redirects_and_caps_hops(monkeypatch):
    import socket

    def fake_getaddrinfo(host, port):
        if host in ("internal.example.org", "localhost"):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0))]
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]

    monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == "https://acme.example.org/":
            return httpx.Response(301, headers={"Location": "https://www.acme.example.org/"})
        if url == "https://www.acme.example.org/":
            return httpx.Response(200, text="<html><title>Acme Corp</title><body>Welcome</body></html>")
        if url == "https://ssrf.example.org/":
            return httpx.Response(302, headers={"Location": "http://127.0.0.1/admin"})
        if url == "https://rebind-hop.example.org/":
            return httpx.Response(302, headers={"Location": "https://internal.example.org/secret"})
        if url.startswith("https://loop.example.org/step"):
            step = int(url.rsplit("step", 1)[1])
            return httpx.Response(302, headers={"Location": f"https://loop.example.org/step{step + 1}"})
        return httpx.Response(404)

    async def _run():
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport, follow_redirects=True) as client:
            status, body, final_url = await safe_fetch_text(client, "https://acme.example.org/")
            assert status == 200
            assert "Acme Corp" in body
            assert final_url == "https://www.acme.example.org/"

            status_ssrf, body_ssrf, final_ssrf = await safe_fetch_text(client, "https://ssrf.example.org/")
            assert status_ssrf == 0
            assert body_ssrf == ""
            assert final_ssrf == "http://127.0.0.1/admin"

            status_rebind, body_rebind, _ = await safe_fetch_text(client, "https://rebind-hop.example.org/")
            assert status_rebind == 0
            assert body_rebind == ""

            status_loop, body_loop, _ = await safe_fetch_text(client, "https://loop.example.org/step0")
            assert status_loop == 0
            assert body_loop == ""

    asyncio.run(_run())


def test_junk_and_exclusion_filtering():
    assert is_junk_company("yelp.com", "Best Plumbers") is True
    assert is_junk_company("gmail.com", "Personal") is True
    assert is_junk_company("rivalcorp.io", "Rival Corp", ["rivalcorp.io"]) is True
    assert is_junk_company("brightlearn.io", "BrightLearn", ["rivalcorp.io"]) is False


def test_discovery_deduplicates_domains():
    async def _run():
        DISCOVERY_PROVIDERS["mock_ten"] = MockTenCompanyProvider()
        try:
            res = await discover_companies(
                industries=["EdTech"],
                countries=["USA"],
                regions=["Austin"],
                keywords=["training"],
                excluded_industries=[],
                excluded_companies=[],
                providers=["mock_ten"],
                provider_secrets={},
                provider_settings={},
                limit=12,
            )
            domains = [c["domain"] for c in res["companies"]]
            assert len(domains) == len(set(domains))
            assert len(domains) == 10
        finally:
            DISCOVERY_PROVIDERS.pop("mock_ten", None)

    asyncio.run(_run())


def test_published_email_fallback_skips_noreply_and_consumer_domains():
    profile = {
        "website": "https://acmelearn.com",
        "published_emails": [
            "noreply@acmelearn.com",
            "founder@gmail.com",
            "logo@2x.png",
            "hello@acmelearn.com",
        ],
    }
    contacts = _select_published_fallback_contacts(profile, "Acme Learn", "acmelearn.com", 2)
    assert len(contacts) == 1
    assert contacts[0]["email"] == "hello@acmelearn.com"
    assert contacts[0]["source"] == "website_published"


def test_malformed_ipv6_urls_do_not_raise():
    assert same_site_url("https://acmelearn.com", "https://[not-ipv6]/contact") == ""
    assert same_site_url("https://acmelearn.com", "//[broken-host/about") == ""
    assert normalize_domain("https://[not-ipv6]/about") == ""
    assert normalize_website_url("https://[not-ipv6]/about") == ""


def test_malformed_marked_section_html_does_not_raise():
    from prospecting_service.modules.profiler import extract_page_summary, extract_phones_from_html, _find_candidate_links

    bad_html = "<html><body><![Vd[broken binary garbage</body></html>"
    assert extract_phones_from_html(bad_html, domain="acme.com") == []
    assert _find_candidate_links("https://acme.com", bad_html) == {}
    summary = extract_page_summary("https://acme.com", "home", bad_html, domain="acme.com")
    assert summary["url"] == "https://acme.com"
    assert extract_from_jsonld(bad_html, "https://acme.com") == []
    assert extract_from_html_cards(bad_html, "https://acme.com") == []


def test_anthropic_provider_and_runtime_alias(monkeypatch):
    from prospecting_service.ai.anthropic_provider import AnthropicProvider

    captured: Dict[str, Any] = {}

    class DummyResp:
        status_code = 200

        def json(self):
            return {
                "model": "claude-haiku-4-5-20251001",
                "content": [{"type": "text", "text": '{"relevance_adjustment": 8, "explanation": "Good fit"}'}],
                "usage": {"input_tokens": 120, "output_tokens": 25},
            }

    class DummyAsyncClient:
        def __init__(self, timeout=60.0):
            captured["timeout"] = timeout

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, headers=None, json=None):
            captured["url"] = url
            captured["headers"] = headers
            captured["json"] = json
            return DummyResp()

    monkeypatch.setattr(httpx, "AsyncClient", DummyAsyncClient)

    async def _run():
        settings = ServiceSettings(
            default_ai_provider="claude_cli",
            anthropic_api_key="sk-ant-test-key",
            anthropic_model="claude-haiku-4-5-20251001",
        )
        runtime = AIRuntime(settings=settings)
        selected = runtime.select_provider("claude_cli")
        assert isinstance(selected, AnthropicProvider)
        assert selected.is_configured() is True

        parsed, resp = await runtime.complete_json("System prompt", "User prompt")
        assert resp.ok is True
        assert resp.provider == "anthropic"
        assert resp.input_tokens == 120
        assert resp.output_tokens == 25
        assert parsed == {"relevance_adjustment": 8, "explanation": "Good fit"}
        assert captured["url"] == "https://api.anthropic.com/v1/messages"
        assert captured["headers"]["x-api-key"] == "sk-ant-test-key"
        assert captured["headers"]["anthropic-version"] == "2023-06-01"
        assert captured["json"]["system"] == "System prompt"

    asyncio.run(_run())


def test_profiler_tech_and_ats_detection():
    html = """
    <html>
      <script src="https://js.hs-scripts.com/123.js"></script>
      <script src="https://assets.calendly.com/widget.js"></script>
      <a href="https://boards.greenhouse.io/brightlearn">Careers</a>
    </html>
    """
    techs = detect_technologies(html)
    assert "HubSpot" in techs
    assert "Calendly" in techs
    boards = detect_ats_boards(html)
    assert boards == [{"provider": "greenhouse", "slug": "brightlearn"}]


def test_buying_signals_include_evidence_and_source():
    async def _run():
        profile = {
            "status": "PROFILED",
            "website": "https://brightlearn.io",
            "technologies": ["HubSpot", "Google Ads"],
            "ats_boards": [],
            "pages": [
                {
                    "page_type": "careers",
                    "url": "https://brightlearn.io/careers",
                    "text_excerpt": "We are hiring instructional designers and expanding to new locations.",
                }
            ],
        }
        signals = await detect_buying_signals(
            profile,
            enabled_signal_types=["hiring", "tech_adoption", "growth_indicator", "expansion"],
        )
        assert len(signals) >= 3
        for sig in signals:
            assert sig["evidence"]
            assert sig["source_url"]
            assert sig["observed_at"]
            assert sig["verification_status"] in ("VERIFIED", "OBSERVED", "INFERRED")

    asyncio.run(_run())


def test_decision_makers_extraction_never_fabricates():
    async def _run():
        html_jsonld = """
        <script type="application/ld+json">
          {"@type": "Person", "name": "Rahul Sharma", "jobTitle": "Founder and CEO", "sameAs": "https://linkedin.com/in/rahul"}
        </script>
        """
        people = extract_from_jsonld(html_jsonld, "https://brightlearn.io/about")
        assert len(people) == 1
        assert people[0]["full_name"] == "Rahul Sharma"
        assert people[0]["job_title"] == "Founder and CEO"

        card_html = """
        <div><h3>Team Services</h3><p>Contact Support</p></div>
        <div><h3>Elena Vance</h3><p>VP of Marketing</p></div>
        """
        card_people = extract_from_html_cards(card_html, "https://brightlearn.io/team")
        assert [p["full_name"] for p in card_people] == ["Elena Vance"]

        empty_profile = {"raw_html_by_type": {"home": "<html><body>No people here</body></html>"}, "pages": [], "website": "https://x.io"}
        none_found = await discover_decision_makers(empty_profile)
        assert none_found == []

    asyncio.run(_run())


def test_email_enrichment_and_honest_verification_statuses(monkeypatch):
    async def _run():
        assert infer_pattern_from_published(["jane.doe@brightlearn.io"], "brightlearn.io") == "{f}.{l}"

        async def fake_mx(domain: str):
            return "aspmx.l.google.com"

        monkeypatch.setattr("prospecting_service.modules.enrichment.resolve_mx_host", fake_mx)
        monkeypatch.setattr("prospecting_service.modules.verification.resolve_mx_host", fake_mx)

        enriched = await enrich_contacts(
            [{"first_name": "Rahul", "last_name": "Sharma", "job_title": "Founder"}],
            domain="brightlearn.io",
            published_emails=["jane.doe@brightlearn.io"],
        )
        assert enriched[0]["email"] == "rahul.sharma@brightlearn.io"
        assert enriched[0]["email_verification_status"] == "unknown"

        unverified = await verify_email_address("rahul.sharma@brightlearn.io", provider_secrets={})
        assert unverified["status"] == "unknown"
        assert unverified["verified_at"] is None

        async def fake_reoon(email, key):
            return "catch_all"

        monkeypatch.setattr("prospecting_service.modules.verification.verify_via_reoon", fake_reoon)
        catch_all = await verify_email_address("rahul.sharma@brightlearn.io", provider_secrets={"reoon": {"api_key": "k"}})
        assert catch_all["status"] == "catch_all"

        async def fake_zb(email, key):
            return "verified"

        monkeypatch.setattr("prospecting_service.modules.verification.verify_via_zerobounce", fake_zb)
        verified = await verify_email_address("rahul.sharma@brightlearn.io", provider_secrets={"zerobounce": {"api_key": "k"}})
        assert verified["status"] == "verified"
        assert verified["verified_at"] is not None

    asyncio.run(_run())


def test_qualification_scoring_and_ai_runtime_retry():
    async def _run():
        flaky = FlakyAIProvider(fail_times=1)
        rt = AIRuntime(settings=ServiceSettings(ai_max_retries=2), providers={"flaky_mock": flaky})

        result = await qualify_prospect(
            company={"name": "BrightLearn", "industry": "EdTech", "country": "USA", "company_size": "20-100"},
            profile={"status": "PROFILED", "summary": "EdTech training platform", "pages": []},
            signals=[{"signal_type": "hiring", "title": "Hiring designers", "evidence": "3 roles", "verification_status": "VERIFIED"}],
            contact={"full_name": "Rahul Sharma", "job_title": "Founder", "email": "rahul@brightlearn.io", "email_verification_status": "verified"},
            icp={"target_industries": ["EdTech"], "target_countries": ["USA"], "company_size": "20-100", "target_titles": ["Founder"]},
            product={"problems_solved": ["training"]},
            min_score=60,
            use_ai=True,
            ai_runtime=rt,
        )
        assert flaky.calls == 2
        assert result["status"] == "QUALIFIED"
        assert result["score"] >= 80
        assert "explanation" in result

    asyncio.run(_run())


def test_fastapi_service_secret_auth(monkeypatch):
    monkeypatch.setenv("PROSPECTING_SERVICE_SECRET", "top-secret-token")
    client = TestClient(app_module.app)
    assert client.get("/health").status_code == 200
    assert client.post("/v1/discover", json={"organization_id": 1}).status_code == 401
    resp = client.post(
        "/v1/discover",
        headers={"X-Service-Secret": "top-secret-token"},
        json={"organization_id": 1, "providers": ["business_directory"]},
    )
    assert resp.status_code == 200


def test_nova_client_idempotency_and_retry(monkeypatch):
    async def _run():
        calls = []

        class FakeResp:
            def __init__(self, status_code, payload):
                self.status_code = status_code
                self._payload = payload

            def json(self):
                return self._payload

        class FakeClient:
            def __init__(self, *args, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            async def post(self, url, headers=None, json=None):
                calls.append((url, headers, json))
                if len(calls) == 1:
                    return FakeResp(503, {"error": "temporary"})
                return FakeResp(201, {"data": {"status": "created", "lead": {"id": 42}}})

        monkeypatch.setattr(httpx, "AsyncClient", FakeClient)
        idem = build_idempotency_key(1, 5, "rahul@brightlearn.io", "brightlearn.io")
        res = await transfer_lead_to_nova(
            nova_backend_url="http://127.0.0.1:3001",
            api_key="ase_test_key",
            organization_id=1,
            payload={"email": "rahul@brightlearn.io"},
            idempotency_key=idem,
            max_retries=2,
        )
        assert res["ok"] is True
        assert len(calls) == 2
        assert calls[0][1]["Idempotency-Key"] == idem

    asyncio.run(_run())


def test_controlled_ten_company_dry_run_pipeline(monkeypatch):
    async def _run():
        DISCOVERY_PROVIDERS["mock_ten"] = MockTenCompanyProvider()

        async def fake_profile(website, name=""):
            return {
                "status": "PROFILED",
                "company_name": name,
                "domain": normalize_domain(website),
                "website": website,
                "summary": "Online corporate learning software.",
                "pages": [{"page_type": "careers", "url": f"{website}/careers", "text_excerpt": "We are hiring instructional designers."}],
                "raw_html_by_type": {
                    "about": '<script type="application/ld+json">{"@type":"Person","name":"Maya Patel","jobTitle":"CEO"}</script>'
                },
                "technologies": ["HubSpot"],
                "ats_boards": [],
                "published_emails": [],
            }

        async def fake_mx(domain):
            return "aspmx.l.google.com"

        monkeypatch.setattr("prospecting_service.modules.pipeline.profile_company_website", fake_profile)
        monkeypatch.setattr("prospecting_service.modules.enrichment.resolve_mx_host", fake_mx)
        monkeypatch.setattr("prospecting_service.modules.verification.resolve_mx_host", fake_mx)

        try:
            req = PipelineRunRequest(
                organization_id=1,
                campaign_id=99,
                company_info={"product_name": "NOVA", "problems_solved": ["learning"]},
                icp_config={"target_industries": ["EdTech"], "target_countries": ["USA"], "company_size": "20-100", "target_titles": ["CEO"]},
                signals_contact_config={"max_contacts_per_company": 1, "email_verification_preference": True, "min_qualification_score": 60},
                providers=["mock_ten"],
                target_count=10,
                dry_run=True,
                auto_import=True,
            )
            out = await run_prospecting_pipeline(req, ai_runtime=None)
            assert out["dry_run"] is True
            assert out["summary"]["companies_discovered"] == 10
            assert out["summary"]["companies_profiled"] == 10
            assert out["summary"]["direct_imports"] == 0
            assert out["imports"] == []
        finally:
            DISCOVERY_PROVIDERS.pop("mock_ten", None)

    asyncio.run(_run())


def test_published_email_fallback_skips_noreply_and_consumer_domains():
    profile = {
        "website": "https://acmelearn.com",
        "published_emails": [
            "noreply@acmelearn.com",
            "founder@gmail.com",
            "logo@2x.png",
            "hello@acmelearn.com",
        ],
    }
    contacts = _select_published_fallback_contacts(profile, "Acme Learn", "acmelearn.com", 2)
    assert len(contacts) == 1
    assert contacts[0]["email"] == "hello@acmelearn.com"
    assert contacts[0]["source"] == "website_published"


def test_malformed_ipv6_urls_do_not_raise():
    assert same_site_url("https://acmelearn.com", "https://[not-ipv6]/contact") == ""
    assert same_site_url("https://acmelearn.com", "//[broken-host/about") == ""
    assert normalize_domain("https://[not-ipv6]/about") == ""
    assert normalize_website_url("https://[not-ipv6]/about") == ""


def test_malformed_marked_section_html_does_not_raise():
    from prospecting_service.modules.profiler import extract_page_summary, extract_phones_from_html, _find_candidate_links

    bad_html = "<html><body><![Vd[broken binary garbage</body></html>"
    assert extract_phones_from_html(bad_html, domain="acme.com") == []
    assert _find_candidate_links("https://acme.com", bad_html) == {}
    summary = extract_page_summary("https://acme.com", "home", bad_html, domain="acme.com")
    assert summary["url"] == "https://acme.com"
    assert extract_from_jsonld(bad_html, "https://acme.com") == []
    assert extract_from_html_cards(bad_html, "https://acme.com") == []


def test_anthropic_provider_and_runtime_alias(monkeypatch):
    from prospecting_service.ai.anthropic_provider import AnthropicProvider

    captured: Dict[str, Any] = {}

    class DummyResp:
        status_code = 200

        def json(self):
            return {
                "model": "claude-haiku-4-5-20251001",
                "content": [{"type": "text", "text": '{"relevance_adjustment": 8, "explanation": "Good fit"}'}],
                "usage": {"input_tokens": 120, "output_tokens": 25},
            }

    class DummyAsyncClient:
        def __init__(self, timeout=60.0):
            captured["timeout"] = timeout

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, headers=None, json=None):
            captured["url"] = url
            captured["headers"] = headers
            captured["json"] = json
            return DummyResp()

    monkeypatch.setattr(httpx, "AsyncClient", DummyAsyncClient)

    async def _run():
        settings = ServiceSettings(
            default_ai_provider="claude_cli",
            anthropic_api_key="sk-ant-test-key",
            anthropic_model="claude-haiku-4-5-20251001",
        )
        runtime = AIRuntime(settings=settings)
        selected = runtime.select_provider("claude_cli")
        assert isinstance(selected, AnthropicProvider)
        assert selected.is_configured() is True

        parsed, resp = await runtime.complete_json("System prompt", "User prompt")
        assert resp.ok is True
        assert resp.provider == "anthropic"
        assert resp.input_tokens == 120
        assert resp.output_tokens == 25
        assert parsed == {"relevance_adjustment": 8, "explanation": "Good fit"}
        assert captured["url"] == "https://api.anthropic.com/v1/messages"
        assert captured["headers"]["x-api-key"] == "sk-ant-test-key"
        assert captured["headers"]["anthropic-version"] == "2023-06-01"
        assert captured["json"]["system"] == "System prompt"

    asyncio.run(_run())
