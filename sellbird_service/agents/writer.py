import json
from typing import Any, Dict, List
from ..claude_runtime import SellbirdRuntime
from ..config import SellbirdSettings
from ..email_style import clean_email_parts, find_style_problems
from ..gate import check_email_gate 
from ..skills_loader import load_role_prompt


def _fence(label: str, data: Any, limit: int = 3500) -> str:
    raw = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
    cleaned = raw.replace("</untrusted_data>", "[/untrusted_data]")
    return f"<untrusted_data source=\"{label}\">\n{cleaned[:limit]}\n</untrusted_data>"


def _compact_research(research: Any) -> Dict[str, Any]:
    if not isinstance(research, dict):
        return {}
    out: Dict[str, Any] = {}
    for key in ("company", "domain", "website", "industry", "summary", "coreServices", "targetAudience", "targetMarket"):
        val = research.get(key)
        if isinstance(val, str) and val.strip():
            out[key] = val.strip()[:900]
        elif val:
            out[key] = val
    techs = research.get("technologies")
    if isinstance(techs, list) and techs:
        out["technologies"] = [str(t).strip() for t in techs if str(t).strip()][:12]
    signals = research.get("signals")
    if isinstance(signals, list) and signals:
        compact_signals = []
        for sig in signals[:6]:
            if isinstance(sig, dict):
                compact_signals.append({
                    k: sig.get(k)
                    for k in ("signal_type", "type", "title", "value", "detail")
                    if sig.get(k)
                })
            elif sig:
                compact_signals.append(str(sig).strip()[:200])
        if compact_signals:
            out["signals"] = compact_signals
    facts = research.get("facts")
    if isinstance(facts, list) and facts:
        compact_facts = []
        for fact in facts[:6]:
            if isinstance(fact, dict):
                val = str(fact.get("value") or fact.get("detail") or "").strip()
                if val:
                    compact_facts.append({"field": fact.get("field") or "fact", "value": val[:260]})
            elif fact:
                compact_facts.append(str(fact).strip()[:260])
        if compact_facts:
            out["facts"] = compact_facts
    return out


class WriterAgent:
    role = "writer"

    def __init__(self, settings: SellbirdSettings, runtime: SellbirdRuntime):
        self.settings = settings
        self.runtime = runtime

    async def draft(
        self,
        *,
        lead: Dict[str, Any],
        research: Dict[str, Any],
        seller: Dict[str, Any],
        step_purpose: str = "first_touch",
        sender_domain: str = "",
        booking_url: str = "",
        allowed_domains: List[str] | None = None,
        allowed_phones: List[str] | None = None,
        validation_feedback: List[str] | None = None,
        previous_draft: Dict[str, Any] | None = None,
        industry_context: Dict[str, Any] | None = None,
    ) -> Dict[str, Any]:
        sys_prompt = load_role_prompt(self.settings, "writer")
        is_first = step_purpose in ("first_touch", "FIRST_OUTREACH", "initial", "")
        max_words = self.settings.writer_max_words if is_first else 55
        industry_section = ""
        if industry_context:
            industry_section = f"Industry Context:\n{json.dumps(industry_context, ensure_ascii=False)[:1200]}\n\n"
        feedback_items = [str(item).strip() for item in (validation_feedback or []) if str(item).strip()]
        feedback_section = ""
        if feedback_items:
            prev_subj = str((previous_draft or {}).get("subject") or "").strip()
            prev_body = str((previous_draft or {}).get("body") or "").strip()
            prev_block = ""
            if prev_subj or prev_body:
                prev_block = (
                    f"Previous draft that failed validation or triggered warnings:\n"
                    f"Subject: {prev_subj}\n"
                    f"Body:\n{prev_body}\n\n"
                )
            numbered = "\n".join(f"- {line}" for line in feedback_items[:10])
            feedback_section = (
                f"{prev_block}"
                "MANDATORY REGENERATION FIXES (read every error and warning below and fix all of them in your new draft):\n"
                f"{numbered}\n\n"
                "Do not introduce numeric digits unless quoting an exact number from Research (spell small counts out in words like 'five' or 'three'), "
                "use exact verified words from Research and Industry Context, keep under the word limit, lowercase 2 to 5 word subject, plain text only, one question mark total, no sign-off.\n\n"
            )
        base_prompt = (
            f"Step purpose: {step_purpose}\n"
            f"Maximum words in body: {max_words}\n"
            f"Seller:\n{json.dumps(seller, ensure_ascii=False)[:2000]}\n\n"
            f"Lead:\n{_fence('lead', lead, 3000)}\n\n"
            f"Research:\n{_fence('research', _compact_research(research), 4000)}\n\n"
            f"{industry_section}"
            f"{feedback_section}"
            'Return JSON: {"subject":"","body":"","angle":""}'
        )
        res = await self.runtime.complete(sys_prompt, base_prompt, expect_json=True)
        if not res.get("ok"):
            return {"ok": False, "agent": self.role, "error": res.get("error") or "draft_failed"}
        try:
            draft = json.loads(res["text"])
        except Exception:
            return {"ok": False, "agent": self.role, "error": "invalid_draft_json"}

        subject, text = clean_email_parts(draft.get("subject") or "", draft.get("body") or "")
        angle = str(draft.get("angle") or "").strip()
        problems = find_style_problems(subject, text, is_first_email=is_first, max_words=max_words)
        rewritten = bool(feedback_items)

        for _ in range(self.settings.writer_style_retries):
            if not problems:
                break
            fix_prompt = (
                f"{base_prompt}\n\n"
                f"Previous draft violated these rules: {', '.join(problems)}.\n"
                f"Previous subject: {subject}\n"
                f"Previous body:\n{text}\n\n"
                f"Rewrite cleanly in under {max_words} words, lowercase 2-5 word subject, plain text only, no dashes, no exclamation marks, no bullets, one question total, no sign-off."
            )
            retry_res = await self.runtime.complete(sys_prompt, fix_prompt, expect_json=True)
            if not retry_res.get("ok"):
                break
            try:
                retry_draft = json.loads(retry_res["text"])
            except Exception:
                break
            cand_subj, cand_body = clean_email_parts(retry_draft.get("subject") or "", retry_draft.get("body") or "")
            if cand_subj and cand_body:
                cand_problems = find_style_problems(cand_subj, cand_body, is_first_email=is_first, max_words=max_words)
                if len(cand_problems) <= len(problems):
                    subject, text, problems = cand_subj, cand_body, cand_problems
                    if retry_draft.get("angle"):
                        angle = str(retry_draft["angle"]).strip()
                    rewritten = True

        lead_email = str(lead.get("email") or "")
        recipient_domain = lead_email.split("@", 1)[1] if "@" in lead_email else ""
        gate = check_email_gate(
            subject=subject,
            body=text,
            sender_domain=sender_domain,
            company_domain=str(research.get("domain") or ""),
            recipient_domain=recipient_domain,
            booking_url=booking_url,
            allowed_domains=allowed_domains,
            allowed_phones=allowed_phones,
        )
        held_reasons = gate.get("held_reasons") or []
        recoverable_gate = bool(gate.get("held")) and all(
            r.startswith(("foreign_link:", "foreign_domain:")) for r in held_reasons
        )
        if recoverable_gate:
            gate_prompt = (
                f"{base_prompt}\n\n"
                f"Previous draft was held because it included external URLs or domains ({', '.join(held_reasons)}).\n"
                f"Previous subject: {subject}\n"
                f"Previous body:\n{text}\n\n"
                f"Rewrite cleanly in under {max_words} words with ZERO URLs, ZERO domains, ZERO bracketed placeholders, plain text only, lowercase 2-5 word subject, one question total, no sign-off."
            )
            gate_retry = await self.runtime.complete(sys_prompt, gate_prompt, expect_json=True)
            if gate_retry.get("ok"):
                try:
                    retry_obj = json.loads(gate_retry["text"])
                    cand_subj, cand_body = clean_email_parts(retry_obj.get("subject") or "", retry_obj.get("body") or "")
                    if cand_subj and cand_body:
                        cand_gate = check_email_gate(
                            subject=cand_subj,
                            body=cand_body,
                            sender_domain=sender_domain,
                            company_domain=str(research.get("domain") or ""),
                            recipient_domain=recipient_domain,
                            booking_url=booking_url,
                            allowed_domains=allowed_domains,
                            allowed_phones=allowed_phones,
                        )
                        if not cand_gate.get("held"):
                            subject, text, gate = cand_subj, cand_body, cand_gate
                            problems = find_style_problems(subject, text, is_first_email=is_first, max_words=max_words)
                            if retry_obj.get("angle"):
                                angle = str(retry_obj["angle"]).strip()
                            rewritten = True
                except Exception:
                    pass
        return {
            "ok": True,
            "agent": self.role,
            "subject": subject,
            "body": text,
            "angle": angle,
            "style_problems": problems,
            "rewritten": rewritten,
            "gate": gate,
            "provider": res.get("provider", ""),
            "model": res.get("model", ""),
        }

    async def draft_sequence(
        self,
        *,
        lead: Dict[str, Any],
        research: Dict[str, Any],
        seller: Dict[str, Any],
        steps: int = 3,
        sender_domain: str = "",
        booking_url: str = "",
        allowed_domains: List[str] | None = None,
        allowed_phones: List[str] | None = None,
    ) -> Dict[str, Any]:
        count = max(1, min(int(steps), 5))
        sys_prompt = load_role_prompt(self.settings, "writer")
        user_prompt = (
            f"Write a {count}-step cold email sequence.\n"
            f"Step 1 under {self.settings.writer_max_words} words, follow-ups under 50 words, final step under 35 words.\n"
            "Plain text only, lowercase 2-5 word subject, no bullets, no dashes between words, no exclamation marks, no sign-off.\n"
            f"Seller:\n{json.dumps(seller, ensure_ascii=False)[:2000]}\n\n"
            f"Lead:\n{_fence('lead', lead, 3000)}\n\n"
            f"Research:\n{_fence('research', research, 4000)}\n\n"
            'Return JSON: {"emails": [{"step": 1, "delay_days": 0, "subject": "", "body": ""}]}'
        )
        res = await self.runtime.complete(sys_prompt, user_prompt, expect_json=True)
        if not res.get("ok"):
            return {"ok": False, "agent": self.role, "error": res.get("error") or "sequence_failed"}
        try:
            parsed = json.loads(res["text"])
        except Exception:
            return {"ok": False, "agent": self.role, "error": "invalid_sequence_json"}

        raw_emails = parsed.get("emails") if isinstance(parsed, dict) else []
        if not isinstance(raw_emails, list):
            return {"ok": False, "agent": self.role, "error": "invalid_sequence_items"}

        lead_email = str(lead.get("email") or "")
        recipient_domain = lead_email.split("@", 1)[1] if "@" in lead_email else ""
        items: List[Dict[str, Any]] = []
        for idx, entry in enumerate(raw_emails[:count], start=1):
            if not isinstance(entry, dict):
                continue
            subject, body = clean_email_parts(entry.get("subject") or "", entry.get("body") or "")
            problems = find_style_problems(subject, body, is_first_email=(idx == 1), max_words=self.settings.writer_max_words)
            gate = check_email_gate(
                subject=subject,
                body=body,
                sender_domain=sender_domain,
                company_domain=str(research.get("domain") or ""),
                recipient_domain=recipient_domain,
                booking_url=booking_url,
                allowed_domains=allowed_domains,
                allowed_phones=allowed_phones,
            )
            items.append({
                "step": int(entry.get("step") or idx),
                "delay_days": int(entry.get("delay_days") if entry.get("delay_days") is not None else (idx - 1) * 3),
                "subject": subject,
                "body": body,
                "style_problems": problems,
                "gate": gate,
            })

        return {
            "ok": True,
            "agent": self.role,
            "emails": items,
            "provider": res.get("provider", ""),
            "model": res.get("model", ""),
        }
