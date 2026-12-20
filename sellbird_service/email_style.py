import re
from typing import List, Tuple

AI_TELL_PHRASES = (
    "i hope this finds you",
    "hope this email finds you",
    "hope you're doing well",
    "hope you are doing well",
    "in today's",
    "picture this",
    "what if i told you",
    "here's what i keep",
    "worth a quick chat",
    "worth a quick look",
    "worth a quick call",
    "i'd love to",
    "just wanted to",
    "wanted to reach out",
    "reaching out because",
    "just following up",
    "circling back",
    "game-changer",
    "game changer",
    "cutting-edge",
    "revolutionize",
    "supercharge",
    "streamlining outreach",
    "let me know if you're interested",
    "are you the right person",
    "no pressure",
    "no obligation",
    "as an ai",
)

BULLET_RE = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s+", re.MULTILINE)
URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
SIGNOFF_TAIL_RE = re.compile(
    r"\n+(?:best(?:\s+regards)?|regards|thanks|thank\s+you|cheers|sincerely|warmly)[,\s]*\n*[^\n]{0,60}$",
    re.IGNORECASE,
)
DASH_SIGNOFF_RE = re.compile(r"\n+(?:—|--)\s*[^\n]{1,60}$")


def clean_email_parts(subject: str, body: str) -> Tuple[str, str]:
    subj = re.sub(r"\s+", " ", str(subject or "")).strip().strip('"').strip("'")
    text = str(body or "").replace("\r\n", "\n").strip()
    text = SIGNOFF_TAIL_RE.sub("", text).strip()
    text = DASH_SIGNOFF_RE.sub("", text).strip()
    text = text.replace("—", ", ").replace("–", ", ")
    text = re.sub(r"[ \t]+-[ \t]+", ", ", text)
    text = re.sub(r"\s+([,.?])", r"\1", text)
    text = re.sub(r"!", ".", text)
    text = re.sub(r"^((?:hi|hello|dear)\b[^\n.!?,]{1,40},)[ \t]*\n?[ \t]*(?=\S)", r"\1\n\n", text, flags=re.IGNORECASE)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return subj, text


def find_style_problems(
    subject: str,
    body: str,
    *,
    is_first_email: bool = True,
    max_words: int = 65,
) -> List[str]:
    problems: List[str] = []
    subj = str(subject or "").strip()
    text = str(body or "").strip()
    low_subj = subj.lower()
    low_body = text.lower()

    if not subj:
        problems.append("missing_subject")
    else:
        subj_words = len(re.findall(r"\S+", subj))
        if subj_words > 6:
            problems.append("subject_over_6_words")
        if "quick question" in low_subj:
            problems.append("banned_subject_quick_question")

    if not text:
        problems.append("empty_body")
        return problems

    words = len(re.findall(r"\S+", text))
    limit = max_words if is_first_email else 55
    if words > limit:
        problems.append(f"too_long:{words}_words_max_{limit}")

    if "—" in text or "–" in text or re.search(r"\s-\s", text):
        problems.append("contains_dash_between_words")

    if "!" in text:
        problems.append("contains_exclamation_mark")

    if BULLET_RE.search(text):
        problems.append("contains_bullet_list")

    if "**" in text or "__" in text:
        problems.append("contains_markdown_formatting")

    if text.count("?") > 1:
        problems.append("multiple_questions")

    if is_first_email and URL_RE.search(text):
        problems.append("link_in_first_email")

    for phrase in AI_TELL_PHRASES:
        if phrase in low_body or phrase in low_subj:
            problems.append(f"ai_tell:{phrase}")

    return list(dict.fromkeys(problems))
