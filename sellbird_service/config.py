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


def _as_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not str(raw).strip():
        return default
    return str(raw).strip().lower() in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class SellbirdSettings:
    host: str
    port: int
    service_secret: str
    ai_provider: str
    claude_model: str
    anthropic_api_key: str
    anthropic_model: str
    anthropic_base_url: str
    ai_timeout_seconds: float
    ai_max_retries: int
    max_daily_calls: int
    max_concurrent_calls: int
    fallback_openai: bool
    openai_api_key: str
    openai_model: str
    openai_base_url: str
    prospecting_url: str
    prospecting_service_secret: str
    skills_dir: Path
    prompts_dir: Path
    writer_max_words: int
    writer_style_retries: int


def _default_anthropic_model() -> str:
    explicit = os.getenv("SELLBIRD_ANTHROPIC_MODEL", "").strip()
    if explicit:
        return explicit
    raw_claude = os.getenv("SELLBIRD_CLAUDE_MODEL", "").strip()
    if raw_claude.lower().startswith("claude-") and " " not in raw_claude:
        return raw_claude
    return "claude-haiku-4-5-20251001"


def load_settings() -> SellbirdSettings:
    return SellbirdSettings(
        host=os.getenv("SELLBIRD_HOST", "127.0.0.1").strip() or "127.0.0.1",
        port=int(os.getenv("SELLBIRD_PORT", "8093")),
        service_secret=os.getenv("SELLBIRD_SERVICE_SECRET", "").strip(),
        ai_provider=os.getenv("SELLBIRD_AI_PROVIDER", "anthropic").strip().lower() or "anthropic",
        claude_model=os.getenv("SELLBIRD_CLAUDE_MODEL", "").strip(),
        anthropic_api_key=os.getenv("ANTHROPIC_API_KEY", "").strip(),
        anthropic_model=_default_anthropic_model(),
        anthropic_base_url=os.getenv("ANTHROPIC_BASE_URL", "https://api.anthropic.com/v1").strip().rstrip("/"),
        ai_timeout_seconds=float(os.getenv("SELLBIRD_TIMEOUT_SECONDS", "90")),
        ai_max_retries=int(os.getenv("SELLBIRD_AI_MAX_RETRIES", "1")),
        max_daily_calls=max(1, int(os.getenv("SELLBIRD_MAX_DAILY_CALLS", "150"))),
        max_concurrent_calls=max(1, int(os.getenv("SELLBIRD_MAX_CONCURRENT_CALLS", "2"))),
        fallback_openai=_as_bool("SELLBIRD_FALLBACK_OPENAI", True),
        openai_api_key=os.getenv("OPENAI_API_KEY", "").strip(),
        openai_model=os.getenv("SELLBIRD_OPENAI_MODEL", os.getenv("OPENAI_MODEL", "gpt-4o-mini")).strip(),
        openai_base_url=os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1").strip().rstrip("/"),
        prospecting_url=os.getenv("PROSPECTING_SERVICE_URL", "http://127.0.0.1:8092").strip().rstrip("/"),
        prospecting_service_secret=os.getenv("PROSPECTING_SERVICE_SECRET", "").strip(),
        skills_dir=Path(os.getenv("SELLBIRD_SKILLS_DIR", str(SERVICE_ROOT / "skills"))),
        prompts_dir=Path(os.getenv("SELLBIRD_PROMPTS_DIR", str(SERVICE_ROOT / "prompts"))),
        writer_max_words=max(35, int(os.getenv("SELLBIRD_WRITER_MAX_WORDS", "60"))),
        writer_style_retries=max(0, min(2, int(os.getenv("SELLBIRD_WRITER_STYLE_RETRIES", "1")))),
    )
