import asyncio
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional
import httpx
from .config import SellbirdSettings, load_settings

REQUIRED_CLAUDE_FLAGS = (
    "--safe-mode",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--tools",
    "--output-format",
)

STRIPPED_ENV = (
    "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD",
    "CLAUDE_CODE_SIMPLE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_ENV_FILE",
    "CLAUDE_PROJECT_DIR",
    "CLAUDECODE",
    "OLDPWD",
)


def _find_claude_executable() -> str:
    found = shutil.which("claude")
    if not found:
        return ""
    if os.name == "nt" and found.lower().endswith((".cmd", ".bat")):
        shim = Path(found)
        try:
            content = shim.read_text(encoding="utf-8", errors="replace")
            m = re.search(r'"(?:%~?dp0%?\\)?((?:[A-Za-z]:\\)?[^"%]*?\bclaude\.exe)"', content, re.IGNORECASE)
            if m:
                target = m.group(1).replace("\\", "/")
                candidate = Path(target) if re.match(r"[A-Za-z]:/", target) else shim.parent / target
                if candidate.is_file() and candidate.stat().st_size >= 4096:
                    return str(candidate)
        except OSError:
            return ""
        fallback = shim.parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
        if fallback.is_file() and fallback.stat().st_size >= 4096:
            return str(fallback)
        return ""
    return found


def _isolated_env(cwd: str) -> dict:
    env = dict(os.environ)
    for key in STRIPPED_ENV:
        env.pop(key, None)
    env["PWD"] = cwd
    env["CLAUDE_CODE_SAFE_MODE"] = "1"
    return env


def _supports_isolation_flags(exe: str) -> bool:
    if not exe:
        return False
    try:
        with tempfile.TemporaryDirectory(prefix="sellbird-claude-check-") as tmp:
            proc = subprocess.run(
                [exe, "--help"],
                cwd=tmp,
                env=_isolated_env(tmp),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=20,
            )
            if proc.returncode != 0:
                return False
            help_text = (proc.stdout or "") + (proc.stderr or "")
            return all(
                re.search(rf"(?<![\w-]){re.escape(flag)}(?![\w-])", help_text)
                for flag in REQUIRED_CLAUDE_FLAGS
            )
    except Exception:
        return False


def _extract_json_block(text: str) -> str:
    raw = str(text or "").strip()
    if not raw:
        return ""
    if raw.startswith("```"):
        m = re.search(r"```(?:json)?\s*([\s\S]*?)```", raw, re.IGNORECASE)
        if m:
            raw = m.group(1).strip()
        else:
            raw = re.sub(r"^```(?:json)?\s*", "", raw, flags=re.IGNORECASE)
            raw = re.sub(r"\s*```$", "", raw).strip()
    try:
        json.loads(raw)
        return raw
    except Exception:
        pass
    first_obj = raw.find("{")
    last_obj = raw.rfind("}")
    if first_obj != -1 and last_obj > first_obj:
        candidate = raw[first_obj : last_obj + 1].strip()
        try:
            json.loads(candidate)
            return candidate
        except Exception:
            return candidate
    first_arr = raw.find("[")
    last_arr = raw.rfind("]")
    if first_arr != -1 and last_arr > first_arr:
        return raw[first_arr : last_arr + 1].strip()
    return raw


class SellbirdRuntime:
    def __init__(self, settings: Optional[SellbirdSettings] = None):
        self.settings = settings or load_settings()
        self._exe = _find_claude_executable()
        self._verified: Optional[bool] = None
        self._semaphore = asyncio.Semaphore(self.settings.max_concurrent_calls)
        self._usage_day = ""
        self._daily_calls = 0

    def _rollover_day(self) -> None:
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        if self._usage_day != today:
            self._usage_day = today
            self._daily_calls = 0

    def budget_status(self) -> Dict[str, Any]:
        self._rollover_day()
        remaining = max(0, self.settings.max_daily_calls - self._daily_calls)
        return {
            "day": self._usage_day,
            "used": self._daily_calls,
            "limit": self.settings.max_daily_calls,
            "remaining": remaining,
            "within_budget": remaining > 0,
        }

    def is_anthropic_ready(self) -> bool:
        return bool(self.settings.anthropic_api_key)

    def is_claude_cli_ready(self) -> bool:
        if not self._exe:
            self._exe = _find_claude_executable()
        if not self._exe:
            return False
        if self._verified is None:
            self._verified = _supports_isolation_flags(self._exe)
        return bool(self._verified)

    def is_claude_ready(self) -> bool:
        if self.is_anthropic_ready():
            return True
        return self.is_claude_cli_ready()

    def _resolve_anthropic_model(self, raw_model: str = "") -> str:
        candidate = (raw_model or "").strip()
        low = candidate.lower()
        if low.startswith("claude-") and " " not in candidate:
            return candidate
        if "sonnet" in low and not low.startswith("gpt-"):
            return "claude-sonnet-4-20250514"
        if "haiku" in low and not low.startswith("gpt-"):
            return "claude-haiku-4-5-20251001"
        return (self.settings.anthropic_model or "claude-haiku-4-5-20251001").strip()

    async def _run_anthropic(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        model: str = "",
        timeout: float = 90.0,
        max_tokens: int = 4096,
    ) -> Dict[str, Any]:
        api_key = self.settings.anthropic_api_key
        if not api_key:
            return {"ok": False, "text": "", "provider": "anthropic", "error": "anthropic_api_key_missing"}

        self._rollover_day()
        if self._daily_calls >= self.settings.max_daily_calls:
            return {"ok": False, "text": "", "provider": "anthropic", "error": "daily_budget_reached"}

        chosen_model = self._resolve_anthropic_model(model)
        payload: Dict[str, Any] = {
            "model": chosen_model,
            "max_tokens": max(512, int(max_tokens or 4096)),
            "temperature": 0.2,
            "messages": [{"role": "user", "content": (user_prompt or "Continue.").strip()}],
        }
        if system_prompt:
            payload["system"] = system_prompt

        started = time.monotonic()
        async with self._semaphore:
            self._rollover_day()
            if self._daily_calls >= self.settings.max_daily_calls:
                return {"ok": False, "text": "", "provider": "anthropic", "error": "daily_budget_reached"}
            self._daily_calls += 1
            try:
                async with httpx.AsyncClient(timeout=timeout) as client:
                    resp = await client.post(
                        f"{self.settings.anthropic_base_url}/messages",
                        headers={
                            "x-api-key": api_key,
                            "anthropic-version": "2023-06-01",
                            "content-type": "application/json",
                        },
                        json=payload,
                    )
                duration_ms = int((time.monotonic() - started) * 1000)
                if resp.status_code != 200:
                    return {
                        "ok": False,
                        "text": "",
                        "provider": "anthropic",
                        "model": chosen_model,
                        "duration_ms": duration_ms,
                        "error": f"http_{resp.status_code}",
                    }
                data = resp.json()
                blocks = data.get("content") or []
                text = "".join(
                    str(b.get("text") or "")
                    for b in blocks
                    if isinstance(b, dict) and b.get("type") == "text"
                )
                usage = data.get("usage") or {}
                return {
                    "ok": bool(text.strip()),
                    "text": text,
                    "provider": "anthropic",
                    "model": str(data.get("model") or chosen_model),
                    "input_tokens": int(usage.get("input_tokens") or 0),
                    "output_tokens": int(usage.get("output_tokens") or 0),
                    "cost_usd": 0.0,
                    "duration_ms": duration_ms,
                    "error": "" if text.strip() else "empty_response",
                }
            except Exception as exc:
                return {
                    "ok": False,
                    "text": "",
                    "provider": "anthropic",
                    "model": chosen_model,
                    "duration_ms": int((time.monotonic() - started) * 1000),
                    "error": type(exc).__name__,
                }

    async def _run_claude(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        model: str = "",
        timeout: float = 90.0,
    ) -> Dict[str, Any]:
        if not self.is_claude_cli_ready():
            return {"ok": False, "text": "", "provider": "claude_cli", "error": "claude_cli_unavailable"}

        self._rollover_day()
        if self._daily_calls >= self.settings.max_daily_calls:
            return {"ok": False, "text": "", "provider": "claude_cli", "error": "daily_budget_reached"}

        def _pick_claude_alias(val: str) -> str:
            low = val.lower()
            if "opus" in low:
                return "opus" if " " in val else val
            if "sonnet" in low:
                return "sonnet" if " " in val else val
            if "haiku" in low:
                return "haiku" if " " in val else val
            if any(low.startswith(p) for p in ("claude-", "fable")):
                return val
            return ""

        raw_model = (model or "").strip()
        cfg_model = self.settings.claude_model.strip()
        chosen_model = _pick_claude_alias(raw_model) or _pick_claude_alias(cfg_model)
        cmd = [
            self._exe,
            "-p",
            "--output-format",
            "json",
            "--tools",
            "",
            "--strict-mcp-config",
            "--safe-mode",
            "--disable-slash-commands",
            "--no-session-persistence",
        ]
        if chosen_model:
            cmd.extend(["--model", chosen_model])

        full_prompt = f"{system_prompt}\n\n{user_prompt}".strip()
        started = time.monotonic()

        async with self._semaphore:
            self._rollover_day()
            if self._daily_calls >= self.settings.max_daily_calls:
                return {"ok": False, "text": "", "provider": "claude_cli", "error": "daily_budget_reached"}
            self._daily_calls += 1
            try:
                with tempfile.TemporaryDirectory(prefix="sellbird-claude-run-", ignore_cleanup_errors=True) as tmp:
                    proc = await asyncio.create_subprocess_exec(
                        *cmd,
                        cwd=tmp,
                        env=_isolated_env(tmp),
                        stdin=asyncio.subprocess.PIPE,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                    )
                    try:
                        stdout, _ = await asyncio.wait_for(
                            proc.communicate(full_prompt.encode("utf-8")),
                            timeout=timeout,
                        )
                    except asyncio.TimeoutError:
                        try:
                            proc.kill()
                            await proc.wait()
                        except ProcessLookupError:
                            pass
                        return {
                            "ok": False,
                            "text": "",
                            "provider": "claude_cli",
                            "model": chosen_model,
                            "duration_ms": int((time.monotonic() - started) * 1000),
                            "error": "timeout",
                        }
            except Exception as exc:
                return {
                    "ok": False,
                    "text": "",
                    "provider": "claude_cli",
                    "model": chosen_model,
                    "duration_ms": int((time.monotonic() - started) * 1000),
                    "error": type(exc).__name__,
                }

        duration_ms = int((time.monotonic() - started) * 1000)
        raw = stdout.decode("utf-8", errors="replace").strip()
        if proc.returncode != 0:
            err_msg = f"exit_{proc.returncode}"
            try:
                err_payload = json.loads(raw)
                api_err = str(err_payload.get("api_error") or "").strip()
                res_txt = str(err_payload.get("result") or "").strip()
                if api_err or res_txt:
                    err_msg = f"{api_err or err_msg}: {res_txt}".strip(": ")
            except Exception:
                pass
            return {
                "ok": False,
                "text": "",
                "provider": "claude_cli",
                "model": chosen_model,
                "duration_ms": duration_ms,
                "error": err_msg,
            }
        try:
            payload = json.loads(raw)
            text = str(payload.get("result") or "")
            is_err = bool(payload.get("is_error"))
            usage = payload.get("usage") or {}
            return {
                "ok": (not is_err and bool(text.strip())),
                "text": text,
                "provider": "claude_cli",
                "model": chosen_model or "claude-code",
                "input_tokens": int(usage.get("input_tokens") or 0),
                "output_tokens": int(usage.get("output_tokens") or 0),
                "cost_usd": float(payload.get("total_cost_usd") or 0.0),
                "duration_ms": int(payload.get("duration_ms") or duration_ms),
                "error": "provider_error" if is_err else "",
            }
        except json.JSONDecodeError:
            return {
                "ok": bool(raw),
                "text": raw,
                "provider": "claude_cli",
                "model": chosen_model or "claude-code",
                "input_tokens": 0,
                "output_tokens": 0,
                "cost_usd": 0.0,
                "duration_ms": duration_ms,
                "error": "" if raw else "empty_response",
            }

    async def _run_openai(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        model: str = "",
        timeout: float = 60.0,
        expect_json: bool = False,
    ) -> Dict[str, Any]:
        api_key = self.settings.openai_api_key
        if not api_key:
            return {"ok": False, "text": "", "provider": "openai", "error": "openai_api_key_missing"}
        chosen_model = (model or self.settings.openai_model).strip()
        if chosen_model.lower().startswith("gpt-6") or "opus" in chosen_model.lower() or "sonnet" in chosen_model.lower():
            chosen_model = "gpt-4o-mini"
        payload: Dict[str, Any] = {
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
                    f"{self.settings.openai_base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                    json=payload,
                )
            duration_ms = int((time.monotonic() - started) * 1000)
            if resp.status_code != 200:
                return {"ok": False, "text": "", "provider": "openai", "model": chosen_model, "duration_ms": duration_ms, "error": f"http_{resp.status_code}"}
            data = resp.json()
            text = str((((data.get("choices") or [{}])[0]).get("message") or {}).get("content") or "")
            usage = data.get("usage") or {}
            return {
                "ok": bool(text.strip()),
                "text": text,
                "provider": "openai",
                "model": str(data.get("model") or chosen_model),
                "input_tokens": int(usage.get("prompt_tokens") or 0),
                "output_tokens": int(usage.get("completion_tokens") or 0),
                "cost_usd": 0.0,
                "duration_ms": duration_ms,
                "error": "" if text.strip() else "empty_response",
            }
        except Exception as exc:
            return {
                "ok": False,
                "text": "",
                "provider": "openai",
                "model": chosen_model,
                "duration_ms": int((time.monotonic() - started) * 1000),
                "error": type(exc).__name__,
            }

    async def complete(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        model: str = "",
        timeout: Optional[float] = None,
        expect_json: bool = False,
    ) -> Dict[str, Any]:
        req_timeout = float(timeout or self.settings.ai_timeout_seconds)
        json_instruction = "\nReturn valid JSON only with no markdown fences." if expect_json else ""
        effective_system = f"{system_prompt}{json_instruction}".strip()

        if self.settings.ai_provider == "openai":
            res = await self._run_openai(effective_system, user_prompt, model=model, timeout=req_timeout, expect_json=expect_json)
            if res.get("ok"):
                if expect_json:
                    res["text"] = _extract_json_block(res["text"])
                return res
            if self.is_anthropic_ready():
                res = await self._run_anthropic(effective_system, user_prompt, model="", timeout=req_timeout)
                if res.get("ok") and expect_json:
                    res["text"] = _extract_json_block(res["text"])
                return res
            if self.is_claude_cli_ready():
                res = await self._run_claude(effective_system, user_prompt, model="", timeout=req_timeout)
                if res.get("ok") and expect_json:
                    res["text"] = _extract_json_block(res["text"])
                return res
            return res

        if self.is_anthropic_ready():
            res = await self._run_anthropic(effective_system, user_prompt, model=model, timeout=req_timeout)
        elif self.settings.ai_provider == "claude_cli" and self.is_claude_cli_ready():
            res = await self._run_claude(effective_system, user_prompt, model=model, timeout=req_timeout)
        else:
            res = {"ok": False, "text": "", "provider": "anthropic", "error": "anthropic_api_key_missing"}

        if res.get("ok"):
            if expect_json:
                res["text"] = _extract_json_block(res["text"])
            return res

        if self.settings.fallback_openai and self.settings.openai_api_key:
            fallback = await self._run_openai(effective_system, user_prompt, model="", timeout=req_timeout, expect_json=expect_json)
            if fallback.get("ok") and expect_json:
                fallback["text"] = _extract_json_block(fallback["text"])
            return fallback

        return res
