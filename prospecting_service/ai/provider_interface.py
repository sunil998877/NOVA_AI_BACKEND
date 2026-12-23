from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Dict


@dataclass
class AIResponse:
    text: str
    provider: str
    model: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    cost_usd: float = 0.0
    duration_ms: int = 0
    ok: bool = True
    error: str = ""
    metadata: Dict[str, Any] = field(default_factory=dict)


class AIProvider(ABC):
    name: str = "base"

    @abstractmethod
    def is_configured(self) -> bool:
        raise NotImplementedError

    @abstractmethod
    async def complete(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        model: str = "",
        timeout: float = 60.0,
        expect_json: bool = False,
    ) -> AIResponse:
        raise NotImplementedError
