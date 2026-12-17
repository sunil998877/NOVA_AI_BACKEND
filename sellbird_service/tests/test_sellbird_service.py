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
