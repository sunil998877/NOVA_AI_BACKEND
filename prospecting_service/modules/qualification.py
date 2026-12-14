import json
import re
from typing import Any, Dict, List, Optional
from ..ai.prompt_manager import qualification_prompts
from ..ai.runtime import AIRuntime


def _norm_list(values: Any) -> List[str]:
    if not values:
        return []
    if isinstance(values, str):
        return [v.strip().lower() for v in re.split(r"[,;|]", values) if v.strip()]
    return [str(v).strip().lower() for v in values if str(v).strip()]


def _email_quality_points(status: str) -> int:
    s = str(status or "").lower()
    if s in ("verified", "deliverable"):
        return 15
    if s in ("risky", "catch_all"):
        return 7
    if s == "unknown":
        return 3
    return 0


async def qualify_prospect(
    *,
    company: Dict[str, Any],
    profile: Dict[str, Any],
    signals: List[Dict[str, Any]],
    contact: Optional[Dict[str, Any]],
    icp: Dict[str, Any],
    product: Dict[str, Any],
    rules: Dict[str, Any] | None = None,
    min_score: int = 60,
    use_ai: bool = True,
    ai_runtime: Optional[AIRuntime] = None,
) -> Dict[str, Any]:
    rules = rules or {}
    weights = {
        "industry_fit": int(rules.get("industry_weight", 20)),
        "company_size_fit": int(rules.get("size_weight", 10)),
        "geographic_fit": int(rules.get("geo_weight", 15)),
        "product_relevance": int(rules.get("product_weight", 15)),
        "buying_signals": int(rules.get("signals_weight", 15)),
        "decision_maker_relevance": int(rules.get("contact_weight", 10)),
        "contact_quality": int(rules.get("email_weight", 15)),
    }

    factor_scores: Dict[str, int] = {}
    evidence: List[str] = []
    missing_info: List[str] = []

    target_industries = _norm_list(icp.get("target_industries"))
    excluded_industries = set(_norm_list(icp.get("excluded_industries")))
    comp_industry = str(company.get("industry") or "").strip().lower()
    if comp_industry and comp_industry in excluded_industries:
        return {
            "score": 0,
            "status": "DISQUALIFIED",
            "threshold_used": min_score,
            "factor_scores": {"excluded_industry": 0},
            "explanation": f"Company industry '{company.get('industry')}' is on excluded list.",
            "evidence": [],
            "missing_info": [],
        }

    if not target_industries:
        factor_scores["industry_fit"] = weights["industry_fit"] // 2
    elif comp_industry and any(t in comp_industry or comp_industry in t for t in target_industries):
        factor_scores["industry_fit"] = weights["industry_fit"]
        evidence.append(f"Industry match: {company.get('industry')}")
    else:
        factor_scores["industry_fit"] = 0
        if not comp_industry:
            missing_info.append("company_industry")

    target_size = str(icp.get("company_size") or "").strip().lower()
    comp_size = str(company.get("company_size") or "").strip().lower()
    if not target_size:
        factor_scores["company_size_fit"] = weights["company_size_fit"] // 2
    elif comp_size and (target_size in comp_size or comp_size in target_size):
        factor_scores["company_size_fit"] = weights["company_size_fit"]
        evidence.append(f"Company size match: {company.get('company_size')}")
    else:
        factor_scores["company_size_fit"] = 0
        if not comp_size:
            missing_info.append("company_size")

    target_countries = _norm_list(icp.get("target_countries"))
    target_regions = _norm_list(icp.get("target_regions"))
    comp_geo = " ".join(
        str(company.get(k) or "").strip().lower() for k in ("country", "region", "city") if company.get(k)
    )
    if not target_countries and not target_regions:
        factor_scores["geographic_fit"] = weights["geographic_fit"] // 2
    elif comp_geo and any(g in comp_geo for g in (target_countries + target_regions)):
        factor_scores["geographic_fit"] = weights["geographic_fit"]
        evidence.append(f"Geographic match: {comp_geo}")
    else:
        factor_scores["geographic_fit"] = 0
        if not comp_geo:
            missing_info.append("company_location")

    keywords = _norm_list(icp.get("company_keywords")) + _norm_list(product.get("problems_solved"))
    summary_text = " ".join(
        [
            str(profile.get("summary") or ""),
            " ".join(p.get("text_excerpt", "")[:600] for p in (profile.get("pages") or [])[:3]),
        ]
    ).lower()
    kw_hits = [k for k in keywords if k and k in summary_text]
    if kw_hits:
        factor_scores["product_relevance"] = weights["product_relevance"]
        evidence.append(f"Relevant website keywords: {', '.join(kw_hits[:4])}")
    elif profile.get("status") == "PROFILED":
        factor_scores["product_relevance"] = weights["product_relevance"] // 3
    else:
        factor_scores["product_relevance"] = 0
        missing_info.append("website_profile")

    verified_sigs = [s for s in (signals or []) if str(s.get("verification_status") or "").upper() in ("VERIFIED", "OBSERVED")]
    if verified_sigs:
        factor_scores["buying_signals"] = weights["buying_signals"]
        evidence.append(f"{len(verified_sigs)} observed/verified buying signal(s)")
    elif signals:
        factor_scores["buying_signals"] = weights["buying_signals"] // 2
        evidence.append(f"{len(signals)} inferred signal(s)")
    else:
        factor_scores["buying_signals"] = 0
        missing_info.append("buying_signals")

    target_titles = _norm_list(icp.get("target_titles"))
    if contact and contact.get("job_title"):
        c_title = str(contact.get("job_title") or "").lower()
        if not target_titles or any(t in c_title for t in target_titles):
            factor_scores["decision_maker_relevance"] = weights["decision_maker_relevance"]
            evidence.append(f"Decision maker: {contact.get('full_name') or ''} ({contact.get('job_title')})")
        else:
            factor_scores["decision_maker_relevance"] = weights["decision_maker_relevance"] // 2
            evidence.append(f"Contact title: {contact.get('job_title')}")
    else:
        factor_scores["decision_maker_relevance"] = 0
        missing_info.append("decision_maker_contact")

    if contact and contact.get("email"):
        v_status = str(contact.get("email_verification_status") or "unknown").lower()
        pts = _email_quality_points(v_status)
        factor_scores["contact_quality"] = min(pts, weights["contact_quality"])
        evidence.append(f"Email status: {v_status}")
        if v_status not in ("verified", "deliverable"):
            missing_info.append("verified_email")
    else:
        factor_scores["contact_quality"] = 0
        missing_info.append("contact_email")

    base_score = max(0, min(sum(factor_scores.values()), 100))
    explanation = "; ".join(evidence) if evidence else "Limited data available for qualification."

    if use_ai and ai_runtime is not None and profile.get("status") == "PROFILED":
        sys_p, user_p = qualification_prompts(
            json.dumps({"name": company.get("name"), "industry": company.get("industry"), "summary": profile.get("summary", "")}),
            json.dumps(icp),
            json.dumps(product),
            json.dumps([{k: s.get(k) for k in ("signal_type", "title", "evidence", "verification_status")} for s in (signals or [])[:5]]),
        )
        ai_res, _ = await ai_runtime.complete_json(sys_p, user_p, timeout=25.0, max_retries=1)
        if isinstance(ai_res, dict):
            adj = max(-10, min(int(ai_res.get("relevance_adjustment") or 0), 10))
            base_score = max(0, min(base_score + adj, 100))
            if ai_res.get("explanation"):
                explanation = f"{ai_res['explanation']} ({explanation})" if evidence else str(ai_res["explanation"])

    if base_score >= min_score:
        status = "QUALIFIED"
    elif base_score >= max(min_score - 20, 30):
        status = "REVIEW"
    else:
        status = "DISQUALIFIED"

    return {
        "score": base_score,
        "status": status,
        "threshold_used": min_score,
        "factor_scores": factor_scores,
        "explanation": explanation,
        "evidence": evidence,
        "missing_info": sorted(set(missing_info)),
    }
