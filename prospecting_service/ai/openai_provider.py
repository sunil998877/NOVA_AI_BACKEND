import time
import httpx
from .provider_interface import AIProvider, AIResponse


class OpenAIProvider(AIProvider):
    name = "openai"

    def __init__(self, api_key: str, default_model: str = "gpt-4o-mini", base_url: str = "https://api.openai.com/v1"):
        self.api_key = (api_key or "").strip()
        self.default_model = (default_model or "gpt-4o-mini").strip()
        self.base_url = (base_url or "https://api.openai.com/v1").rstrip("/")

    def is_configured(self) -> bool:
        return bool(self.api_key)

    async def complete(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        model: str = "",
        timeout: float = 60.0,
        expect_json: bool = False,
    ) -> AIResponse:
        if not self.api_key:
            return AIResponse(text="", provider=self.name, ok=False, error="OPENAI_API_KEY not configured")
        chosen_model = (model or self.default_model).strip()
        payload = {
            "model": chosen_model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": 0.2,
        }
        if expect_json:
            payload["response_format"] = {"type": "json_object"}
        started = time.monotonic()
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.post(
                    f"{self.base_url}/chat/completions",
                    headers={
                        "Authorization": f"Bearer {self.api_key}",
                        "Content-Type": "application/json",
                    },
                    json=payload,
                )
            duration_ms = int((time.monotonic() - started) * 1000)
            if resp.status_code != 200:
                return AIResponse(
                    text="",
                    provider=self.name,
                    model=chosen_model,
                    duration_ms=duration_ms,
                    ok=False,
                    error=f"HTTP {resp.status_code}",
                )
            data = resp.json()
            choices = data.get("choices") or []
            text = ""
            if choices and isinstance(choices[0], dict):
                text = str(((choices[0].get("message") or {}).get("content")) or "")
            usage = data.get("usage") or {}
            return AIResponse(
                text=text,
                provider=self.name,
                model=str(data.get("model") or chosen_model),
                input_tokens=int(usage.get("prompt_tokens") or 0),
                output_tokens=int(usage.get("completion_tokens") or 0),
                duration_ms=duration_ms,
                ok=bool(text.strip()),
                error="" if text.strip() else "Empty model response",
            )
        except Exception as exc:
            duration_ms = int((time.monotonic() - started) * 1000)
            return AIResponse(
                text="",
                provider=self.name,
                model=chosen_model,
                duration_ms=duration_ms,
                ok=False,
                error=type(exc).__name__,
            )
