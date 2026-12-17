import json
import re
from typing import Any, Dict, List
from ..claude_runtime import SellbirdRuntime
from ..config import SellbirdSettings
from ..skills_loader import load_role_prompt

OPT_OUT_TERMS = (
    "unsubscribe",
    "opt out",
    "opt-out",
    "remove me",
    "take me off",
    "stop emailing",
    "stop contacting",
    "do not contact",
    "do not email",
    "never contact",
)

BARE_OPT_OUT_RE = re.compile(r"^\s*(?:stop|unsubscribe|remove|remove me|opt out|no thanks|no thank you|baja|non merci|arret)\s*[.!]?\s*$", re.IGNORECASE)
BOUNCE_TERMS = ("delivery status notification", "undeliverable", "address not found", "user unknown", "550 5.1.1", "mailbox unavailable")
NO_COMPANY_STOP_INTENTS = {"ooo", "wrong_person"}


class HandlerAgent:
    role = "handler"

    def __init__(self, settings: SellbirdSettings, runtime: SellbirdRuntime):
        self.settings = settings
        self.runtime = runtime

    async def handle(
        self,
        *,
        subject: str,
        body: str,
        lead: Dict[str, Any] | None = None,
        history: List[Dict[str, Any]] | None = None,
        seller: Dict[str, Any] | None = None,
        stage: str = "engaged",
    ) -> Dict[str, Any]:
        combined = f"{subject or ''}\n{body or ''}".lower()

        if any(term in combined for term in BOUNCE_TERMS):
            return {
                "ok": True,
                "agent": self.role,
                "intent": "bounce",
                "should_reply": False,
                "stop_company": False,
                "mark_invalid": True,
                "reply_subject": "",
                "reply_body": "",
                "method": "deterministic_bounce",
            }

        if any(term in combined for term in OPT_OUT_TERMS) or BARE_OPT_OUT_RE.match(str(body or "").strip()):
            return {
                "ok": True,
                "agent": self.role,
                "intent": "unsubscribe",
                "should_reply": False,
                "stop_company": True,
                "mark_invalid": False,
                "reply_subject": "",
                "reply_body": "",
                "method": "deterministic_opt_out",
            }

        sys_prompt = load_role_prompt(self.settings, "handler")
        user_prompt = (
            f"Current stage: {stage}\n"
            f"Seller: {json.dumps(seller or {}, ensure_ascii=False)[:1500]}\n"
            f"Lead: {json.dumps(lead or {}, ensure_ascii=False)[:1500]}\n"
            f"History: {json.dumps((history or [])[-5:], ensure_ascii=False)[:2500]}\n"
            f"Inbound reply:\n<untrusted_data source=\"inbound_reply\">\nSubject: {subject}\n\n{str(body or '')[:4000]}\n</untrusted_data>\n\n"
            'Return JSON: {"intent":"interested|question|objection|not_interested|ooo|wrong_person|unsubscribe|escalate","should_reply":true,"stop_company":true,"reply_subject":"","reply_body":""}'
        )
        res = await self.runtime.complete(sys_prompt, user_prompt, expect_json=True)
        if not res.get("ok"):
            return {"ok": False, "agent": self.role, "error": res.get("error") or "reply_handle_failed"}
        try:
            parsed = json.loads(res["text"])
        except Exception:
            return {"ok": False, "agent": self.role, "error": "invalid_reply_json"}

        intent = str(parsed.get("intent") or "escalate").lower()
        stop_company = bool(parsed.get("stop_company", intent not in NO_COMPANY_STOP_INTENTS))
        return {
            "ok": True,
            "agent": self.role,
            "intent": intent,
            "should_reply": bool(parsed.get("should_reply", intent in ("interested", "question", "objection"))),
            "stop_company": stop_company,
            "mark_invalid": False,
            "reply_subject": str(parsed.get("reply_subject") or "").strip(),
            "reply_body": str(parsed.get("reply_body") or "").strip(),
            "provider": res.get("provider", ""),
            "model": res.get("model", ""),
        }
