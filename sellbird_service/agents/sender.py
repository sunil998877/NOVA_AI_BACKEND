from typing import Any, Dict, List
from ..gate import check_email_gate

STOP_STATUSES = {"replied", "opted_out", "lost", "meeting", "closed", "do_not_contact", "bounced"}
DELIVERABLE_EMAIL_STATUSES = {"verified"}


class SenderAgent:
    role = "sender"

    def prepare_send(
        self,
        *,
        lead: Dict[str, Any],
        subject: str,
        body: str,
        require_approval: bool = True,
        allow_risky: bool = False,
        sending_paused: bool = False,
        replies_synced: bool = True,
        sender_domain: str = "",
        company_domain: str = "",
        booking_url: str = "",
        allowed_domains: List[str] | None = None,
        allowed_phones: List[str] | None = None,
    ) -> Dict[str, Any]:
        blocks: List[str] = []
        if sending_paused:
            blocks.append("sending_paused")
        if not replies_synced:
            blocks.append("replies_not_synced")

        lead_status = str(lead.get("status") or "new").strip().lower()
        if lead_status in STOP_STATUSES or lead.get("do_not_contact"):
            blocks.append(f"stop_status:{lead_status}")

        allowed_verifications = set(DELIVERABLE_EMAIL_STATUSES)
        if allow_risky:
            allowed_verifications.add("risky")

        email_status = str(lead.get("email_verification_status") or lead.get("email_status") or "").strip().lower()
        if email_status and email_status not in allowed_verifications:
            blocks.append(f"undeliverable_email_status:{email_status}")

        lead_email = str(lead.get("email") or "")
        recipient_domain = lead_email.split("@", 1)[1] if "@" in lead_email else ""
        gate = check_email_gate(
            subject=subject,
            body=body,
            sender_domain=sender_domain,
            company_domain=company_domain or recipient_domain,
            recipient_domain=recipient_domain,
            booking_url=booking_url,
            allowed_domains=allowed_domains,
            allowed_phones=allowed_phones,
        )

        if blocks:
            decision = "blocked"
        elif gate.get("held"):
            decision = "held"
        elif not gate.get("ok"):
            decision = "blocked"
        elif require_approval:
            decision = "pending_review"
        else:
            decision = "approved"

        return {
            "ok": decision in ("approved", "pending_review"),
            "agent": self.role,
            "decision": decision,
            "can_send_now": decision == "approved",
            "blocks": blocks,
            "gate": gate,
        }
