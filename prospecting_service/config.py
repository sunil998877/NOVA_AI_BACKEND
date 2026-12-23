import os
from dataclasses import dataclass
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parent
BACKEND_ROOT = SERVICE_ROOT.parent


def _load_backend_env() -> None:
    env_path = BACKEND_ROOT / ".env"
    if not env_path.is_file():
        return
    try:
        for raw_line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val
    except OSError:
        return


_load_backend_env()


@dataclass(frozen=True)
class ServiceSettings:
    host: str = os.getenv("PROSPECTING_HOST", "127.0.0.1")
    port: int = int(os.getenv("PROSPECTING_PORT", "8092"))
    service_secret: str = os.getenv("PROSPECTING_SERVICE_SECRET", "")
    nova_backend_url: str = os.getenv("NOVA_BACKEND_URL", "http://127.0.0.1:3001")
    default_ai_provider: str = os.getenv("PROSPECTING_AI_PROVIDER", "openai")
    openai_api_key: str = os.getenv("OPENAI_API_KEY", "")
    openai_model: str = os.getenv("PROSPECTING_OPENAI_MODEL", "gpt-4o-mini")
    openai_base_url: str = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1")
    anthropic_api_key: str = os.getenv("ANTHROPIC_API_KEY", "")
    anthropic_model: str = os.getenv(
        "PROSPECTING_ANTHROPIC_MODEL",
        os.getenv("PROSPECTING_CLAUDE_MODEL", "claude-haiku-4-5-20251001"),
    )
    anthropic_base_url: str = os.getenv("ANTHROPIC_BASE_URL", "https://api.anthropic.com/v1")
    claude_model: str = os.getenv("PROSPECTING_CLAUDE_MODEL", "")
    ai_timeout_seconds: float = float(os.getenv("PROSPECTING_AI_TIMEOUT", "60"))
    ai_max_retries: int = int(os.getenv("PROSPECTING_AI_MAX_RETRIES", "2"))
    http_timeout_seconds: float = float(os.getenv("PROSPECTING_HTTP_TIMEOUT", "12"))


def load_settings() -> ServiceSettings:
    return ServiceSettings(
        host=os.getenv("PROSPECTING_HOST", "127.0.0.1"),
        port=int(os.getenv("PROSPECTING_PORT", "8092")),
        service_secret=os.getenv("PROSPECTING_SERVICE_SECRET", ""),
        nova_backend_url=os.getenv("NOVA_BACKEND_URL", "http://127.0.0.1:3001"),
        default_ai_provider=os.getenv("PROSPECTING_AI_PROVIDER", "openai"),
        openai_api_key=os.getenv("OPENAI_API_KEY", ""),
        openai_model=os.getenv("PROSPECTING_OPENAI_MODEL", "gpt-4o-mini"),
        openai_base_url=os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1"),
        anthropic_api_key=os.getenv("ANTHROPIC_API_KEY", ""),
        anthropic_model=os.getenv(
            "PROSPECTING_ANTHROPIC_MODEL",
            os.getenv("PROSPECTING_CLAUDE_MODEL", "claude-haiku-4-5-20251001"),
        ),
        anthropic_base_url=os.getenv("ANTHROPIC_BASE_URL", "https://api.anthropic.com/v1"),
        claude_model=os.getenv("PROSPECTING_CLAUDE_MODEL", ""),
        ai_timeout_seconds=float(os.getenv("PROSPECTING_AI_TIMEOUT", "60")),
        ai_max_retries=int(os.getenv("PROSPECTING_AI_MAX_RETRIES", "2")),
        http_timeout_seconds=float(os.getenv("PROSPECTING_HTTP_TIMEOUT", "12")),
    )
