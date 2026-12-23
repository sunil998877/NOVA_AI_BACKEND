from pathlib import Path
from typing import Dict, List
from .config import SellbirdSettings

ROLE_SKILL_MAP: Dict[str, List[str]] = {
    "scout": ["signal_playbook"],
    "writer": ["email_frameworks", "signal_playbook", "sales_methodology"],
    "handler": ["objection_handling", "sales_methodology"],
    "general": [],
}


def _read_md(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def load_role_prompt(settings: SellbirdSettings, role: str = "general") -> str:
    clean_role = role if role in ROLE_SKILL_MAP else "general"
    parts: List[str] = []
    sys_text = _read_md(settings.prompts_dir / "system.md")
    if sys_text:
        parts.append(sys_text)
    if clean_role != "general":
        role_text = _read_md(settings.prompts_dir / f"{clean_role}.md")
        if role_text:
            parts.append(role_text)
    for skill_name in ROLE_SKILL_MAP.get(clean_role, []):
        skill_text = _read_md(settings.skills_dir / f"{skill_name}.md")
        if skill_text:
            parts.append(skill_text)
    return "\n\n".join(parts)


def list_loaded_skills(settings: SellbirdSettings) -> List[str]:
    if not settings.skills_dir.is_dir():
        return []
    return sorted(p.stem for p in settings.skills_dir.glob("*.md") if p.is_file())
