from datetime import datetime, timezone
import re
from typing import Any, Dict, List
import httpx


def _utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _ats_feed_url(provider: str, slug: str) -> tuple[str, str]:
    if provider == "greenhouse":
        return f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs", f"https://boards.greenhouse.io/{slug}"
    if provider == "lever":
        return f"https://api.lever.co/v0/postings/{slug}?mode=json", f"https://jobs.lever.co/{slug}"
    if provider == "ashby":
        return f"https://api.ashbyhq.com/posting-api/job-board/{slug}", f"https://jobs.ashbyhq.com/{slug}"
    if provider == "workable":
        return f"https://apply.workable.com/api/v1/widget/accounts/{slug}", f"https://apply.workable.com/{slug}"
    if provider == "smartrecruiters":
        return f"https://api.smartrecruiters.com/v1/companies/{slug}/postings?limit=50", f"https://careers.smartrecruiters.com/{slug}"
    return "", ""


def _parse_ats_roles(provider: str, payload: Any) -> List[str]:
    if provider == "greenhouse" and isinstance(payload, dict):
        return [str(j.get("title") or "").strip() for j in payload.get("jobs") or [] if j.get("title")]
    if provider == "lever" and isinstance(payload, list):
        return [str(j.get("text") or "").strip() for j in payload if j.get("text")]
    if provider in ("ashby", "workable") and isinstance(payload, dict):
        return [str(j.get("title") or "").strip() for j in payload.get("jobs") or [] if j.get("title")]
    if provider == "smartrecruiters" and isinstance(payload, dict):
        return [str(j.get("name") or "").strip() for j in payload.get("content") or [] if j.get("name")]
    return []


async def detect_buying_signals(
    profile: Dict[str, Any],
    *,
    hiring_keywords: List[str] | None = None,
    enabled_signal_types: List[str] | None = None,
) -> List[Dict[str, Any]]:
    now = _utc_iso()
    signals: List[Dict[str, Any]] = []
    allowed = {s.strip().lower() for s in (enabled_signal_types or []) if s}
    check_all = len(allowed) == 0

    def wants(sig_type: str) -> bool:
        return check_all or sig_type in allowed

    pages = profile.get("pages") or []
    home_url = profile.get("website") or (pages[0]["url"] if pages else "")

    if wants("hiring"):
        ats_boards = profile.get("ats_boards") or []
        async with httpx.AsyncClient(timeout=10.0) as client:
            for board in ats_boards[:2]:
                feed_url, board_url = _ats_feed_url(board.get("provider", ""), board.get("slug", ""))
                if not feed_url:
                    continue
                try:
                    resp = await client.get(feed_url, headers={"Accept": "application/json"})
                    if resp.status_code != 200:
                        continue
                    roles = _parse_ats_roles(board["provider"], resp.json())
                    if roles:
                        matched = []
                        if hiring_keywords:
                            for role in roles:
                                low = role.lower()
                                if any(k.lower() in low for k in hiring_keywords):
                                    matched.append(role)
                        sample = matched[:5] if matched else roles[:5]
                        signals.append({
                            "signal_type": "hiring",
                            "signal_code": "ATS_OPEN_ROLES",
                            "title": f"{len(roles)} open roles on {board['provider'].title()}",
                            "evidence": f"Open roles observed: {', '.join(sample)}",
                            "source_url": board_url,
                            "observed_at": now,
                            "confidence": 0.95,
                            "verification_status": "VERIFIED",
                            "metadata": {"total_roles": len(roles), "matched_roles": matched[:10]},
                        })
                except Exception:
                    continue

        careers_pages = [p for p in pages if p.get("page_type") == "careers"]
        if careers_pages and not any(s["signal_type"] == "hiring" for s in signals):
            cp = careers_pages[0]
            if re.search(r"\b(openings|open roles|we['’]?re hiring|join our team|apply now)\b", cp.get("text_excerpt", ""), re.I):
                signals.append({
                    "signal_type": "hiring",
                    "signal_code": "CAREERS_PAGE_ACTIVE",
                    "title": "Active careers page found",
                    "evidence": cp.get("text_excerpt", "")[:220],
                    "source_url": cp.get("url") or home_url,
                    "observed_at": now,
                    "confidence": 0.75,
                    "verification_status": "OBSERVED",
                    "metadata": {},
                })

    techs = profile.get("technologies") or []
    if wants("tech_adoption") and techs:
        signals.append({
            "signal_type": "tech_adoption",
            "signal_code": "TECH_STACK",
            "title": f"Website uses {len(techs)} detected tools",
            "evidence": f"Detected script/platform signatures: {', '.join(techs[:10])}",
            "source_url": home_url,
            "observed_at": now,
            "confidence": 0.90,
            "verification_status": "VERIFIED",
            "metadata": {"technologies": techs},
        })

    if wants("growth_indicator") and ("Google Ads" in techs or "Meta Pixel" in techs):
        ads = [t for t in ("Google Ads", "Meta Pixel") if t in techs]
        signals.append({
            "signal_type": "growth_indicator",
            "signal_code": "PAID_ACQUISITION_TAGS",
            "title": "Active paid advertising tags detected",
            "evidence": f"Detected tracking tags: {', '.join(ads)}",
            "source_url": home_url,
            "observed_at": now,
            "confidence": 0.85,
            "verification_status": "OBSERVED",
            "metadata": {"ad_platforms": ads},
        })

    text_patterns = (
        ("product_launch", "PRODUCT_LAUNCH_MENTION", "New product or service launch mentioned",
         r"\b(introducing|announcing|just launched|new release|new feature|now available)\b"),
        ("expansion", "EXPANSION_MENTION", "Business expansion indicator on website",
         r"\b(new office|expanding to|opened in|now serving|new location|series [abc])\b"),
        ("training_program", "TRAINING_PROGRAM_MENTION", "Training or enablement program mentioned",
         r"\b(training program|academy|certification|onboarding program|workshops?|learning center)\b"),
    )

    for page in pages:
        excerpt = page.get("text_excerpt", "")
        for sig_type, sig_code, title, pattern in text_patterns:
            if not wants(sig_type):
                continue
            m = re.search(pattern, excerpt, re.IGNORECASE)
            if m:
                start = max(0, m.start() - 60)
                end = min(len(excerpt), m.end() + 100)
                snippet = excerpt[start:end].strip()
                signals.append({
                    "signal_type": sig_type,
                    "signal_code": sig_code,
                    "title": title,
                    "evidence": snippet,
                    "source_url": page.get("url") or home_url,
                    "observed_at": now,
                    "confidence": 0.65,
                    "verification_status": "INFERRED",
                    "metadata": {"matched_phrase": m.group(0)},
                })
                break

    return signals
