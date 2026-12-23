import asyncio
import logging
from typing import Any, Dict, List, Optional
from ..config import ServiceSettings, load_settings
from .anthropic_provider import AnthropicProvider
from .openai_provider import OpenAIProvider
from .provider_interface import AIProvider, AIResponse
from .structured_output import extract_json_object

logger = logging.getLogger("nova.prospecting.ai")


class AIRuntime:
    def __init__(self, settings: Optional[ServiceSettings] = None, providers: Optional[Dict[str, AIProvider]] = None):
        self.settings = settings or load_settings()
        self.providers: Dict[str, AIProvider] = providers or {
            "openai": OpenAIProvider(
                api_key=self.settings.openai_api_key,
                default_model=self.settings.openai_model,
                base_url=self.settings.openai_base_url,
            ),
            "anthropic": AnthropicProvider(
                api_key=self.settings.anthropic_api_key,
                default_model=self.settings.anthropic_model,
                base_url=self.settings.anthropic_base_url,
            ),
        }
        self.usage_records: List[Dict[str, Any]] = []

    def select_provider(self, preferred: str = "") -> Optional[AIProvider]:
        order = []
        alias_map = {"claude_cli": "anthropic", "claude": "anthropic"}
        pref = alias_map.get(preferred, preferred)
        if pref and pref in self.providers:
            order.append(pref)
        default_name = alias_map.get(self.settings.default_ai_provider, self.settings.default_ai_provider)
        if default_name in self.providers and default_name not in order:
            order.append(default_name)
        for name in self.providers:
            if name not in order:
                order.append(name)
        for name in order:
            provider = self.providers[name]
            if provider.is_configured():
                return provider
        return None

    async def complete_json(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        provider_name: str = "",
        model: str = "",
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
    ) -> tuple[Optional[Dict[str, Any]], AIResponse]:
        provider = self.select_provider(provider_name)
        if not provider:
            return None, AIResponse(text="", provider="none", ok=False, error="No AI provider configured")

        retries = self.settings.ai_max_retries if max_retries is None else max(0, max_retries)
        req_timeout = self.settings.ai_timeout_seconds if timeout is None else timeout
        last_resp = AIResponse(text="", provider=provider.name, ok=False, error="not_executed")

        for attempt in range(retries + 1):
            if attempt > 0:
                await asyncio.sleep(min(2.0 ** attempt, 8.0))
            last_resp = await provider.complete(
                system_prompt,
                user_prompt,
                model=model,
                timeout=req_timeout,
                expect_json=True,
            )
            self._record_usage(last_resp)
            if last_resp.ok:
                parsed = extract_json_object(last_resp.text)
                if parsed is not None:
                    return parsed, last_resp
                last_resp = AIResponse(
                    text=last_resp.text,
                    provider=last_resp.provider,
                    model=last_resp.model,
                    input_tokens=last_resp.input_tokens,
                    output_tokens=last_resp.output_tokens,
                    duration_ms=last_resp.duration_ms,
                    ok=False,
                    error="invalid_json",
                )
            else:
                logger.warning("AI call failed provider=%s attempt=%s error=%s", provider.name, attempt + 1, last_resp.error)

        return None, last_resp

    def _record_usage(self, response: AIResponse) -> None:
        self.usage_records.append({
            "provider": response.provider,
            "model": response.model,
            "input_tokens": response.input_tokens,
            "output_tokens": response.output_tokens,
            "cost_usd": response.cost_usd,
            "duration_ms": response.duration_ms,
            "ok": response.ok,
            "error": response.error,
        })
        if len(self.usage_records) > 500:
            self.usage_records = self.usage_records[-500:]
