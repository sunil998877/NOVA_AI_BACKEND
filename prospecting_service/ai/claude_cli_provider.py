import asyncio
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from .provider_interface import AIProvider, AIResponse


REQUIRED_CLAUDE_FLAGS = (
    "--safe-mode",
    "--setting-sources",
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
        with tempfile.TemporaryDirectory(prefix="nova-claude-check-") as tmp:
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


class ClaudeCliProvider(AIProvider):
    name = "claude_cli"

    def __init__(self, default_model: str = ""):
        self.default_model = (default_model or "").strip()
        self._exe = _find_claude_executable()
        self._verified = False

    def is_configured(self) -> bool:
        if not self._exe:
            self._exe = _find_claude_executable()
        if not self._exe:
            return False
        if not self._verified:
            self._verified = _supports_isolation_flags(self._exe)
        return self._verified

    async def complete(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        model: str = "",
        timeout: float = 90.0,
        expect_json: bool = False,
    ) -> AIResponse:
        if not self.is_configured():
            return AIResponse(text="", provider=self.name, ok=False, error="Claude CLI unavailable or unisolated")
        chosen_model = (model or self.default_model).strip()
        cmd = [
            self._exe,
            "-p",
            "--output-format",
            "json",
            "--tools",
            "",
            "--strict-mcp-config",
            "--safe-mode",
            "--setting-sources",
            "",
            "--disable-slash-commands",
            "--no-session-persistence",
        ]
        if chosen_model:
            cmd.extend(["--model", chosen_model])
        full_prompt = f"{system_prompt}\n\n{user_prompt}"
        started = time.monotonic()
        try:
            with tempfile.TemporaryDirectory(prefix="nova-claude-run-", ignore_cleanup_errors=True) as tmp:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    cwd=tmp,
                    env=_isolated_env(tmp),
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                try:
                    stdout, stderr = await asyncio.wait_for(
                        proc.communicate(full_prompt.encode("utf-8")),
                        timeout=timeout,
                    )
                except asyncio.TimeoutError:
                    try:
                        proc.kill()
                        await proc.wait()
                    except ProcessLookupError:
                        pass
                    return AIResponse(
                        text="",
                        provider=self.name,
                        model=chosen_model,
                        duration_ms=int((time.monotonic() - started) * 1000),
                        ok=False,
                        error="timeout",
                    )
            duration_ms = int((time.monotonic() - started) * 1000)
            if proc.returncode != 0:
                return AIResponse(
                    text="",
                    provider=self.name,
                    model=chosen_model,
                    duration_ms=duration_ms,
                    ok=False,
                    error=f"exit_{proc.returncode}",
                )
            raw = stdout.decode("utf-8", errors="replace").strip()
            try:
                payload = json.loads(raw)
                text = str(payload.get("result") or "")
                is_err = bool(payload.get("is_error"))
                usage = payload.get("usage") or {}
                return AIResponse(
                    text=text,
                    provider=self.name,
                    model=chosen_model,
                    input_tokens=int(usage.get("input_tokens") or 0),
                    output_tokens=int(usage.get("output_tokens") or 0),
                    cost_usd=float(payload.get("total_cost_usd") or 0.0),
                    duration_ms=int(payload.get("duration_ms") or duration_ms),
                    ok=(not is_err and bool(text.strip())),
                    error="provider_error" if is_err else "",
                )
            except json.JSONDecodeError:
                return AIResponse(
                    text=raw,
                    provider=self.name,
                    model=chosen_model,
                    duration_ms=duration_ms,
                    ok=bool(raw),
                )
        except Exception as exc:
            return AIResponse(
                text="",
                provider=self.name,
                model=chosen_model,
                duration_ms=int((time.monotonic() - started) * 1000),
                ok=False,
                error=type(exc).__name__,
            )
