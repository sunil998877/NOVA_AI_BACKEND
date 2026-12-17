import json
from typing import Any, Dict, List
import httpx
from ..claude_runtime import SellbirdRuntime
from ..config import SellbirdSettings
from ..skills_loader import load_role_prompt


def _fence(label: str, data: Any, limit: int = 4000) -> str:
    raw = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
    cleaned = raw.replace("</untrusted_data>", "[/untrusted_data]")
    return f"<untrusted_data source=\"{label}\">\n{cleaned[:limit]}\n</untrusted_data>"


class ScoutAgent:
    role = "scout"

    def __init__(self, settings: SellbirdSettings, runtime: SellbirdRuntime):
        self.settings = settings
        self.runtime = runtime

    async def discover_via_prospecting(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        if not self.settings.prospecting_url:
            return {"ok": False, "error": "prospecting_url_missing"}
        headers = {"Content-Type": "application/json"}
        if self.settings.prospecting_service_secret:
            headers["X-Service-Secret"] = self.settings.prospecting_service_secret
        try:
            async with httpx.AsyncClient(timeout=45.0) as client:
                resp = await client.post(
                    f"{self.settings.prospecting_url}/v1/pipeline/run",
                    headers=headers,
                    json=payload,
                )
            if resp.status_code != 200:
                return {"ok": False, "error": f"http_{resp.status_code}"}
            return {"ok": True, "data": resp.json()}
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__}

    async def evaluate(
        self,
        *,
        company: Dict[str, Any],
        signals: List[Dict[str, Any]] | None = None,
        icp: Dict[str, Any] | None = None,
        product: Dict[str, Any] | None = None,
        use_ai: bool = True,
    ) -> Dict[str, Any]:
        sig_list = signals or []
        base_score = 40
        reasons: List[str] = []
        if company.get("domain") or company.get("website"):
            base_score += 15
            reasons.append("has_website")
        if sig_list:
            base_score += min(30, len(sig_list) * 10)
            reasons.extend(str(s.get("signal_type") or s.get("type") or "signal") for s in sig_list[:3])
        if company.get("email") or company.get("verified_contacts"):
            base_score += 15
            reasons.append("has_contact")

        score = min(100, base_score)
        angle = ""
        ai_used = False

        if use_ai:
            sys_prompt = load_role_prompt(self.settings, "scout")
            user_prompt = (
                f"ICP:\n{json.dumps(icp or {}, ensure_ascii=False)[:1500]}\n\n"
                f"Product:\n{json.dumps(product or {}, ensure_ascii=False)[:1500]}\n\n"
                f"Company:\n{_fence('company', company, 3000)}\n\n"
                f"Signals:\n{_fence('signals', sig_list, 2500)}\n\n"
                'Return JSON: {"score": 0, "angle": "", "reasons": []}'
            )
            res = await self.runtime.complete(sys_prompt, user_prompt, expect_json=True)
            if res.get("ok"):
                try:
                    parsed = json.loads(res["text"])
                    if isinstance(parsed, dict):
                        ai_score = parsed.get("score")
                        if isinstance(ai_score, (int, float)):
                            score = max(0, min(100, int(ai_score)))
                        angle = str(parsed.get("angle") or "").strip()
                        if isinstance(parsed.get("reasons"), list) and parsed["reasons"]:
                            reasons = [str(x).strip() for x in parsed["reasons"] if str(x).strip()][:5]
                        ai_used = True
                except Exception:
                    pass

        return {
            "ok": True,
            "agent": self.role,
            "score": score,
            "angle": angle,
            "reasons": list(dict.fromkeys(reasons)),
            "ai_used": ai_used,
        }
