import hmac
import json
from typing import List
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from .agents import AnalystAgent, HandlerAgent, ScoutAgent, SenderAgent, WriterAgent
from .claude_runtime import SellbirdRuntime
from .config import load_settings
from .gate import check_email_gate
from .research import run_company_research
from .schemas import (
    AICompleteRequest,
    AnalystSummaryRequest,
    DraftEmailRequest,
    GateCheckRequest,
    HandleReplyRequest,
    ResearchRequest,
    ScoutEvaluateRequest,
    SenderPrepareRequest,
    SequenceDraftRequest,
)
from .skills_loader import list_loaded_skills, load_role_prompt

settings = load_settings()
runtime = SellbirdRuntime(settings=settings)
scout_agent = ScoutAgent(settings=settings, runtime=runtime)
writer_agent = WriterAgent(settings=settings, runtime=runtime)
sender_agent = SenderAgent()
handler_agent = HandlerAgent(settings=settings, runtime=runtime)
analyst_agent = AnalystAgent()

app = FastAPI(title="NOVA Sellbird Bridge Service", version="1.0.0")


@app.middleware("http")
async def verify_service_secret(request: Request, call_next):
    if request.url.path in ("/health", "/"):
        return await call_next(request)
    expected = load_settings().service_secret
    if expected:
        provided = request.headers.get("X-Service-Secret", "")
        if not provided or not hmac.compare_digest(provided, expected):
            return JSONResponse({"detail": "Unauthorized service request"}, status_code=401)
    return await call_next(request)


@app.get("/health")
def health():
    active_provider = (
        "openai"
        if settings.ai_provider == "openai"
        else ("anthropic" if runtime.is_anthropic_ready() else settings.ai_provider)
    )
    return {
        "ok": True,
        "service": "sellbird-bridge",
        "ai_provider": active_provider,
        "anthropic_ready": runtime.is_anthropic_ready(),
        "claude_ready": runtime.is_claude_ready(),
        "openai_fallback": bool(settings.fallback_openai and settings.openai_api_key),
        "budget": runtime.budget_status(),
        "skills": list_loaded_skills(settings),
        "agents": [
            scout_agent.role,
            writer_agent.role,
            sender_agent.role,
            handler_agent.role,
            analyst_agent.role,
        ],
    }


@app.get("/")
def root():
    return health()


def _flatten_messages(req: AICompleteRequest) -> tuple[str, str]:
    sys_parts: List[str] = []
    if req.system_prompt:
        sys_parts.append(req.system_prompt.strip())
    conv_parts: List[str] = []
    for msg in req.messages:
        role = str(msg.role or "user").strip().lower()
        content = msg.content if isinstance(msg.content, str) else json.dumps(msg.content, ensure_ascii=False)
        if role == "system":
            sys_parts.append(str(content).strip())
        elif role == "assistant":
            conv_parts.append(f"Assistant:\n{str(content).strip()}")
        else:
            conv_parts.append(f"User:\n{str(content).strip()}")
    if req.user_prompt:
        conv_parts.append(req.user_prompt.strip())
    role_prefix = load_role_prompt(settings, req.role)
    if role_prefix and req.role != "general":
        sys_parts.insert(0, role_prefix)
    return "\n\n".join(p for p in sys_parts if p), "\n\n".join(p for p in conv_parts if p)


@app.post("/v1/ai/complete")
async def ai_complete(body: AICompleteRequest):
    sys_prompt, user_prompt = _flatten_messages(body)
    if not user_prompt and not sys_prompt:
        raise HTTPException(status_code=400, detail="Prompt or messages required")
    res = await runtime.complete(
        sys_prompt,
        user_prompt,
        model=body.model,
        timeout=body.timeout,
        expect_json=body.expect_json,
    )
    if not res.get("ok"):
        raise HTTPException(status_code=502, detail=res.get("error") or "ai_completion_failed")
    text = str(res.get("text") or "")
    return {
        "ok": True,
        "text": text,
        "provider": res.get("provider", ""),
        "model": res.get("model", ""),
        "duration_ms": res.get("duration_ms", 0),
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": text},
                "finish_reason": "stop",
            }
        ],
        "usage": {
            "prompt_tokens": int(res.get("input_tokens") or 0),
            "completion_tokens": int(res.get("output_tokens") or 0),
            "total_tokens": int(res.get("input_tokens") or 0) + int(res.get("output_tokens") or 0),
        },
        "budget": runtime.budget_status(),
    }


@app.post("/v1/research")
async def research_company(body: ResearchRequest):
    return await run_company_research(
        settings,
        runtime,
        company_name=body.company_name,
        domain=body.domain,
        website=body.website,
        hiring_keywords=body.hiring_keywords,
        use_ai=body.use_ai,
    )


@app.post("/v1/check-gate")
def check_gate(body: GateCheckRequest):
    return check_email_gate(
        subject=body.subject,
        body=body.body,
        sender_domain=body.sender_domain,
        company_domain=body.company_domain,
        recipient_domain=body.recipient_domain,
        booking_url=body.booking_url,
        allowed_domains=body.allowed_domains,
        allowed_phones=body.allowed_phones,
    )


@app.post("/v1/draft-email")
async def draft_email(body: DraftEmailRequest):
    res = await writer_agent.draft(
        lead=body.lead,
        research=body.research,
        seller=body.seller,
        step_purpose=body.step_purpose,
        sender_domain=body.sender_domain,
        booking_url=body.booking_url,
        allowed_domains=body.allowed_domains,
        allowed_phones=body.allowed_phones,
        validation_feedback=body.validation_feedback,
        previous_draft=body.previous_draft,
        industry_context=body.industry_context,
    )
    if not res.get("ok"):
        raise HTTPException(status_code=502, detail=res.get("error") or "draft_failed")
    return res


@app.post("/v1/handle-reply")
async def handle_reply(body: HandleReplyRequest):
    res = await handler_agent.handle(
        subject=body.subject,
        body=body.body,
        lead=body.lead,
        history=body.history,
        seller=body.seller,
        stage=body.stage,
    )
    if not res.get("ok"):
        raise HTTPException(status_code=502, detail=res.get("error") or "reply_handle_failed")
    return res


@app.post("/v1/agents/scout/score")
async def agent_scout_score(body: ScoutEvaluateRequest):
    return await scout_agent.evaluate(
        company=body.company,
        signals=body.signals,
        icp=body.icp,
        product=body.product,
        use_ai=body.use_ai,
    )


@app.post("/v1/agents/writer/sequence")
async def agent_writer_sequence(body: SequenceDraftRequest):
    res = await writer_agent.draft_sequence(
        lead=body.lead,
        research=body.research,
        seller=body.seller,
        steps=body.steps,
        sender_domain=body.sender_domain,
        booking_url=body.booking_url,
        allowed_domains=body.allowed_domains,
        allowed_phones=body.allowed_phones,
    )
    if not res.get("ok"):
        raise HTTPException(status_code=502, detail=res.get("error") or "sequence_failed")
    return res


@app.post("/v1/agents/sender/evaluate")
def agent_sender_evaluate(body: SenderPrepareRequest):
    return sender_agent.prepare_send(
        lead=body.lead,
        subject=body.subject,
        body=body.body,
        require_approval=body.require_approval,
        allow_risky=body.allow_risky,
        sending_paused=body.sending_paused,
        replies_synced=body.replies_synced,
        sender_domain=body.sender_domain,
        company_domain=body.company_domain,
        booking_url=body.booking_url,
        allowed_domains=body.allowed_domains,
        allowed_phones=body.allowed_phones,
    )


@app.post("/v1/agents/analyst/summary")
def agent_analyst_summary(body: AnalystSummaryRequest):
    return analyst_agent.summarize(body.model_dump())
