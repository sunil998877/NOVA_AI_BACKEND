import re
from typing import Any, Dict, Iterable, List
from urllib.parse import urlparse

BANNED_PHRASES = (
    "act now",
    "buy now",
    "click here",
    "click below",
    "limited time",
    "limited offer",
    "exclusive deal",
    "special offer",
    "risk-free",
    "no obligation",
    "100% free",
    "make money",
    "double your",
    "guaranteed results",
    "i hope this finds you well",
    "hope this email finds you well",
    "i hope this email finds you",
    "picture this",
    "what if i told you",
    "in today's fast-paced world",
    "game-changer",
    "game changer",
    "cutting-edge solution",
    "revolutionize your",
    "unlock your",
    "supercharge your",
    "as an ai",
    "i'm an ai",
    "i am an ai",
    "as a language model",
)

PAYMENT_SOLICITATION_PATTERNS = (
    re.compile(r"\b(?:wire transfer|bank transfer|routing number|account number|iban|swift code)\b", re.IGNORECASE),
    re.compile(r"\b(?:bitcoin|ethereum|usdt|crypto wallet|wallet address|gift card|zelle|venmo)\b", re.IGNORECASE),
)

PROMPT_LEAK_MARKERS = (
    "<untrusted_data",
    "[/untrusted_data]",
    "sellbird/prompts",
    "sellbird/skills",
    "return valid json only",
)

URL_RE = re.compile(r"https?://[^\s<>\"')]+", re.IGNORECASE)
BARE_DOMAIN_RE = re.compile(r"\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|co|dev|app|us|uk|in|de|ca)\b(?:/[^\s<>\"')]*)?", re.IGNORECASE)
PHONE_RE = re.compile(r"(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}")
MERGE_TAG_RE = re.compile(r"\{\{\s*[^}]+\s*\}\}|\{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*\}")

MAX_SUBJECT_LEN = 90
MAX_BODY_WORDS = 220
MAX_LINKS = 1


def _norm_domain(value: str) -> str:
    raw = str(value or "").strip().lower()
    if not raw:
        return ""
    if "://" in raw:
        raw = urlparse(raw).hostname or ""
    raw = raw.split(":")[0].strip(".")
    if raw.startswith("www."):
        raw = raw[4:]
    return raw


def _domain_allowed(domain: str, allowed_domains: Iterable[str]) -> bool:
    d = _norm_domain(domain)
    if not d:
        return True
    for allowed in allowed_domains:
        a = _norm_domain(allowed)
        if not a:
            continue
        if d == a or d.endswith("." + a):
            return True
    return False


def _norm_phone(value: str) -> str:
    return re.sub(r"\D", "", str(value or ""))


def check_email_gate(
    *,
    subject: str,
    body: str,
    sender_domain: str = "",
    company_domain: str = "",
    recipient_domain: str = "",
    allowed_domains: List[str] | None = None,
    allowed_phones: List[str] | None = None,
    booking_url: str = "",
) -> Dict[str, Any]:
    subj = str(subject or "").strip()
    text = str(body or "").strip()
    combined = f"{subj}\n{text}"
    low = combined.lower()

    reasons: List[str] = []
    held_reasons: List[str] = []

    if not subj:
        reasons.append("missing_subject")
    elif len(subj) > MAX_SUBJECT_LEN:
        reasons.append("subject_too_long")

    if not text:
        reasons.append("empty_body")

    words = len(re.findall(r"\S+", text))
    if words > MAX_BODY_WORDS:
        reasons.append("body_too_long")

    if MERGE_TAG_RE.search(combined):
        reasons.append("unresolved_merge_tag")

    for phrase in BANNED_PHRASES:
        if phrase in low:
            reasons.append(f"banned_phrase:{phrase}")

    urls = URL_RE.findall(combined)
    if len(urls) > MAX_LINKS:
        reasons.append("too_many_links")

    permitted_domains = [
        sender_domain,
        company_domain,
        recipient_domain,
        _norm_domain(booking_url),
        *(allowed_domains or []),
    ]
    for url in urls:
        host = _norm_domain(url)
        if host and not _domain_allowed(host, permitted_domains):
            held_reasons.append(f"foreign_link:{host}")

    for match in BARE_DOMAIN_RE.findall(combined):
        host = _norm_domain(match.split("/")[0])
        if host and not _domain_allowed(host, permitted_domains):
            held_reasons.append(f"foreign_domain:{host}")

    permitted_phones = {_norm_phone(p) for p in (allowed_phones or []) if _norm_phone(p)}
    for phone in PHONE_RE.findall(combined):
        digits = _norm_phone(phone)
        if len(digits) >= 10 and digits not in permitted_phones:
            held_reasons.append(f"unknown_phone:{digits[-4:]}")

    for pat in PAYMENT_SOLICITATION_PATTERNS:
        if pat.search(combined):
            held_reasons.append("payment_solicitation")
            break

    for marker in PROMPT_LEAK_MARKERS:
        if marker in low:
            held_reasons.append("prompt_instruction_leak")
            break

    dedup_reasons = list(dict.fromkeys(reasons))
    dedup_held = list(dict.fromkeys(held_reasons))
    return {
        "ok": len(dedup_reasons) == 0 and len(dedup_held) == 0,
        "held": len(dedup_held) > 0,
        "reasons": dedup_reasons,
        "held_reasons": dedup_held,
        "word_count": words,
    }
