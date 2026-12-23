import os
from fastapi.testclient import TestClient
from sellbird_service.app import app
from sellbird_service.config import load_settings
from sellbird_service.email_style import clean_email_parts, find_style_problems
from sellbird_service.gate import check_email_gate

client = TestClient(app)


def _auth_headers():
    secret = load_settings().service_secret or os.getenv("SELLBIRD_SERVICE_SECRET", "")
    return {"X-Service-Secret": secret} if secret else {}


def test_health_endpoint():
    resp = client.get("/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["service"] == "sellbird-bridge"
    assert "budget" in data
    assert data["agents"] == ["scout", "writer", "sender", "handler", "analyst"]


def test_gate_holds_foreign_link_and_payment():
    res = check_email_gate(
        subject="Quick question",
        body="Check https://evil-domain.biz/pay and send a wire transfer.",
        sender_domain="evokeaisolutions.com",
        company_domain="acme.com",
        recipient_domain="acme.com",
    )
    assert res["ok"] is False
    assert res["held"] is True
    assert any(r.startswith("foreign_link:") for r in res["held_reasons"])
    assert "payment_solicitation" in res["held_reasons"]


def test_gate_allows_clean_email():
    res = check_email_gate(
        subject="Quick question about Acme",
        body="Hi Sam, noticed Acme is hiring two SDRs. Are you handling outreach in-house?",
        sender_domain="evokeaisolutions.com",
        company_domain="acme.com",
        recipient_domain="acme.com",
    )
    assert res["ok"] is True
    assert res["held"] is False


def test_handle_reply_opt_out_deterministic():
    resp = client.post(
        "/v1/handle-reply",
        headers=_auth_headers(),
        json={"subject": "Re: Quick question", "body": "Please unsubscribe me from this list."},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["agent"] == "handler"
    assert data["intent"] == "unsubscribe"
    assert data["should_reply"] is False
    assert data["stop_company"] is True


def test_scout_agent_deterministic_scoring():
    resp = client.post(
        "/v1/agents/scout/score",
        headers=_auth_headers(),
        json={
            "company": {"name": "Acme", "domain": "acme.com", "email": "sam@acme.com"},
            "signals": [{"signal_type": "HIRING_ROLE"}],
            "use_ai": False,
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["agent"] == "scout"
    assert data["score"] >= 80


def test_sender_agent_and_analyst_agent():
    sender_resp = client.post(
        "/v1/agents/sender/evaluate",
        headers=_auth_headers(),
        json={
            "lead": {"email": "sam@acme.com", "status": "new", "email_verification_status": "verified"},
            "subject": "Quick note",
            "body": "Hi Sam, noticed Acme opened two sales roles. Handling outbound in-house?",
            "sender_domain": "evokeaisolutions.com",
            "company_domain": "acme.com",
            "require_approval": True,
        },
    )
    assert sender_resp.status_code == 200
    assert sender_resp.json()["decision"] == "pending_review"

    analyst_resp = client.post(
        "/v1/agents/analyst/summary",
        headers=_auth_headers(),
        json={"sent": 20, "replied": 4, "bounced": 2, "meetings": 1, "pending_approval": 3},
    )
    assert analyst_resp.status_code == 200
    analyst_data = analyst_resp.json()
    assert analyst_data["agent"] == "analyst"
    assert analyst_data["kill_switch_recommended"] is True


def test_email_style_rules_and_cleanup():
    subj, body = clean_email_parts(
        "Quick question about Acme!",
        "Hi Sam — I hope this finds you well!\n- Bullet one\n\nBest regards,\nNOVA AI",
    )
    assert "—" not in body
    assert "Best regards" not in body
    problems = find_style_problems(subj, body, is_first_email=True, max_words=60)
    assert "banned_subject_quick_question" in problems
    assert "contains_bullet_list" in problems
    assert any(p.startswith("ai_tell:") for p in problems)
    clean_probs = find_style_problems(
        "outbound at acme",
        "Hi Sam,\n\nSaw Acme is hiring two SDRs. Keeping manual research personal across new accounts slows down first replies.\n\nNOVA AI handles company research and reply-pausing follow-ups automatically. Want to see how it works?",
        is_first_email=True,
        max_words=60,
    )
    assert clean_probs == []

    _, split_body = clean_email_parts(
        "nocode.mba tech stack",
        "Hi Seth, Your site runs Google Analytics, Meta Pixel and Next.js. That manual research costs hours each week. Want me to send it over?",
    )
    assert split_body.startswith("Hi Seth,\n\nYour site runs")


def test_draft_email_injects_validation_feedback_for_regeneration(monkeypatch):
    import sellbird_service.app as app_mod

    captured_prompts = []

    async def fake_complete(sys_prompt, user_prompt, **kwargs):
        captured_prompts.append(user_prompt)
        return {
            "ok": True,
            "text": '{"subject":"contra marketplace outbound","body":"Hi Contra team,\\n\\nContra runs a commission free freelance marketplace for independent software teams, and manual prospect research slows outbound.\\n\\nWant me to send over five researched target accounts?","angle":"marketplace_outbound"}',
            "provider": "mock",
            "model": "mock-claude",
        }

    monkeypatch.setattr(app_mod.writer_agent.runtime, "complete", fake_complete)
    resp = client.post(
        "/v1/draft-email",
        headers=_auth_headers(),
        json={
            "lead": {"company": "Contra", "email": "hello@contra.com"},
            "research": {"company": "Contra", "domain": "contra.com", "summary": "Commission-free freelance marketplace"},
            "seller": {"company": "NOVA AI", "sender_name": "NOVA AI"},
            "step_purpose": "first_touch",
            "sender_domain": "evokeaisolutions.com",
            "industry_context": {"label": "Software", "keywords": ["software", "marketplace"]},
            "previous_draft": {
                "subject": "contra punjab",
                "body": "Hi Contra team,\n\nWant me to send over 5 researched project matches?",
            },
            "validation_feedback": [
                "ERROR UNSUPPORTED_NUMBER: Remove unverified numeric digits and spell out small counts in words.",
                "WARNING WEAK_INDUSTRY_RELEVANCE: Include Software / marketplace industry terms.",
                "WARNING RESEARCH_NOT_USED: Reuse verified phrases from Research.",
            ],
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["rewritten"] is True
    assert "five researched target accounts" in data["body"]
    assert len(captured_prompts) == 1
    assert "MANDATORY REGENERATION FIXES" in captured_prompts[0]
    assert "ERROR UNSUPPORTED_NUMBER" in captured_prompts[0]
    assert "WARNING WEAK_INDUSTRY_RELEVANCE" in captured_prompts[0]
    assert "WARNING RESEARCH_NOT_USED" in captured_prompts[0]
    assert "Industry Context:" in captured_prompts[0]


def test_draft_email_preserves_summary_and_target_market_when_facts_are_huge(monkeypatch):
    import sellbird_service.app as app_mod

    captured_prompts = []

    async def fake_complete(sys_prompt, user_prompt, **kwargs):
        captured_prompts.append(user_prompt)
        return {
            "ok": True,
            "text": '{"subject":"blend-ed training outreach","body":"Hi there,\\n\\nBlend-ed serves training companies across healthcare and cybersecurity. Manual buyer research slows outreach.\\n\\nWant me to send five researched target accounts?","angle":"multi_sector_training"}',
            "provider": "mock",
            "model": "mock-claude",
        }

    monkeypatch.setattr(app_mod.writer_agent.runtime, "complete", fake_complete)
    huge_facts = [
        {
            "field": "website_summary",
            "value": f"Detailed fact {i} " + ("x" * 600),
            "sourceUrl": f"https://www.blend-ed.com/page-{i}",
            "sourceTitle": f"Blend-ed Page {i}",
        }
        for i in range(10)
    ]
    resp = client.post(
        "/v1/draft-email",
        headers=_auth_headers(),
        json={
            "lead": {"company": "Blend-ed", "email": "nadheem@blend-ed.com"},
            "research": {
                "facts": huge_facts,
                "domain": "blend-ed.com",
                "company": "Blend-ed",
                "summary": "Blend-ed is an AI-powered LMS built on Open edX for training companies.",
                "coreServices": "AI-powered LMS platform, AI course creator, white-label branding",
                "targetAudience": "Training companies in healthcare, cybersecurity, and energy sectors.",
            },
            "seller": {"company": "NOVA AI", "sender_name": "NOVA AI"},
            "step_purpose": "first_touch",
        },
    )
    assert resp.status_code == 200
    assert len(captured_prompts) == 1
    assert "Blend-ed is an AI-powered LMS built on Open edX for training companies." in captured_prompts[0]
    assert "AI-powered LMS platform, AI course creator" in captured_prompts[0]
    assert "Training companies in healthcare, cybersecurity, and energy sectors." in captured_prompts[0]


def test_runtime_uses_anthropic_messages_api_and_blocks_openai_fallback_when_disabled(monkeypatch):
    import asyncio
    from dataclasses import replace
    import httpx
    from sellbird_service.claude_runtime import SellbirdRuntime

    captured = {}

    class DummyResp:
        status_code = 200

        def json(self):
            return {
                "model": "claude-haiku-4-5-20251001",
                "content": [{"type": "text", "text": '```json\n{"subject":"acme sdr hiring","body":"Hi Sam,\\n\\nSaw Acme opened two SDR roles. Manual account research slows ramp.\\n\\nWant five researched accounts?","angle":"hiring"}\n```'}],
                "usage": {"input_tokens": 95, "output_tokens": 42},
            }

    class DummyAsyncClient:
        def __init__(self, timeout=90.0):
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

    cfg = replace(
        load_settings(),
        ai_provider="anthropic",
        anthropic_api_key="sk-ant-test",
        anthropic_model="claude-haiku-4-5-20251001",
        fallback_openai=False,
        openai_api_key="sk-openai-should-not-be-used",
    )
    rt = SellbirdRuntime(settings=cfg)
    assert rt.is_anthropic_ready() is True
    assert rt.is_claude_ready() is True

    out = asyncio.run(rt.complete("System rules", "Draft email", model="gpt-4o-mini", expect_json=True))
    assert out["ok"] is True
    assert out["provider"] == "anthropic"
    assert out["model"] == "claude-haiku-4-5-20251001"
    assert captured["url"] == "https://api.anthropic.com/v1/messages"
    assert captured["json"]["model"] == "claude-haiku-4-5-20251001"
    assert out["text"].startswith('{"subject":"acme sdr hiring"')
