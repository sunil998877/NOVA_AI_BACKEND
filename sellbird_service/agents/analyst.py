from typing import Any, Dict


class AnalystAgent:
    role = "analyst"

    def summarize(self, metrics: Dict[str, Any]) -> Dict[str, Any]:
        sent = max(0, int(metrics.get("sent") or 0))
        bounced = max(0, int(metrics.get("bounced") or 0))
        replied = max(0, int(metrics.get("replied") or 0))
        meetings = max(0, int(metrics.get("meetings") or 0))
        pending_approval = max(0, int(metrics.get("pending_approval") or 0))

        reply_rate = round((replied / sent) * 100, 2) if sent else 0.0
        bounce_rate = round((bounced / sent) * 100, 2) if sent else 0.0
        meeting_rate = round((meetings / sent) * 100, 2) if sent else 0.0
        kill_switch_recommended = sent >= 10 and bounce_rate >= 5.0

        return {
            "ok": True,
            "agent": self.role,
            "sent": sent,
            "replied": replied,
            "bounced": bounced,
            "meetings": meetings,
            "pending_approval": pending_approval,
            "reply_rate_pct": reply_rate,
            "bounce_rate_pct": bounce_rate,
            "meeting_rate_pct": meeting_rate,
            "kill_switch_recommended": kill_switch_recommended,
        }
