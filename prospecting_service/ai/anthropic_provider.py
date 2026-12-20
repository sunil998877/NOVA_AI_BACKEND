import time
import httpx
from .provider_interface import AIProvider, AIResponse


class AnthropicProvider(AIProvider):
    """AIProvider backed by the Anthropic Messages API."""

    name = "anthropic"

    def __init__(
        self,
        api_key: str,
        default_model: str = "claude-haiku-4-5-20251001",
        base_url: str = "https://api.anthropic.com/v1",
        max_tokens: int = 2048,
    ):
        self.api_key = (api_key or "").strip()
        self.default_model = (default_model or "claude-haiku-4-5-20251001").strip()
        self.base_url = (base_url or "https://api.anthropic.com/v1").rstrip("/")
        self.max_tokens = max(256, int(max_tokens or 2048))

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
            return AIResponse(text="", provider=self.name, ok=False, error="ANTHROPIC_API_KEY not configured")
        chosen_model = (model or self.default_model).strip()
        payload = {
            "model": chosen_model,
            "max_tokens": self.max_tokens,
            "temperature": 0.2,
            "messages": [{"role": "user", "content": user_prompt}],
        }
        if system_prompt:
            payload["system"] = system_prompt

        started = time.monotonic()
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.post(
                    f"{self.base_url}/messages",
                    headers={
                        "x-api-key": self.api_key,
                        "anthropic-version": "2023-06-01",
                        "content-type": "application/json",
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
            blocks = data.get("content") or []
            text_parts = [
                str(block.get("text") or "")
                for block in blocks
                if isinstance(block, dict) and block.get("type") == "text"
            ]
            text = "".join(text_parts)
            usage = data.get("usage") or {}
            return AIResponse(
                text=text,
                provider=self.name,
                model=str(data.get("model") or chosen_model),
                input_tokens=int(usage.get("input_tokens") or 0),
                output_tokens=int(usage.get("output_tokens") or 0),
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
