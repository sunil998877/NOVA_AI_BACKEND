from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field


class ChatMessage(BaseModel):
    role: str
    content: Any = ""


class AICompleteRequest(BaseModel):
    system_prompt: str = ""
    user_prompt: str = ""
    messages: List[ChatMessage] = Field(default_factory=list)
    role: str = "general"
    model: str = ""
    expect_json: bool = False
    timeout: Optional[float] = None


class ResearchRequest(BaseModel):
    company_name: str = ""
    domain: str = ""
    website: str = ""
    hiring_keywords: List[str] = Field(default_factory=list)
    use_ai: bool = True


class DraftEmailRequest(BaseModel):
    lead: Dict[str, Any] = Field(default_factory=dict)
    research: Dict[str, Any] = Field(default_factory=dict)
    seller: Dict[str, Any] = Field(default_factory=dict)
    step_purpose: str = "first_touch"
    sender_domain: str = ""
    booking_url: str = ""
    allowed_domains: List[str] = Field(default_factory=list)
    allowed_phones: List[str] = Field(default_factory=list)
    validation_feedback: List[str] = Field(default_factory=list)
    previous_draft: Dict[str, Any] = Field(default_factory=dict)
    industry_context: Dict[str, Any] = Field(default_factory=dict)


class SequenceDraftRequest(BaseModel):
    lead: Dict[str, Any] = Field(default_factory=dict)
    research: Dict[str, Any] = Field(default_factory=dict)
    seller: Dict[str, Any] = Field(default_factory=dict)
    steps: int = 3
    sender_domain: str = ""
    booking_url: str = ""
    allowed_domains: List[str] = Field(default_factory=list)
    allowed_phones: List[str] = Field(default_factory=list)


class HandleReplyRequest(BaseModel):
    subject: str = ""
    body: str = ""
    lead: Dict[str, Any] = Field(default_factory=dict)
    history: List[Dict[str, Any]] = Field(default_factory=list)
    seller: Dict[str, Any] = Field(default_factory=dict)
    stage: str = "engaged"


class GateCheckRequest(BaseModel):
    subject: str = ""
    body: str = ""
    sender_domain: str = ""
    company_domain: str = ""
    recipient_domain: str = ""
    booking_url: str = ""
    allowed_domains: List[str] = Field(default_factory=list)
    allowed_phones: List[str] = Field(default_factory=list)


class ScoutEvaluateRequest(BaseModel):
    company: Dict[str, Any] = Field(default_factory=dict)
    signals: List[Dict[str, Any]] = Field(default_factory=list)
    icp: Dict[str, Any] = Field(default_factory=dict)
    product: Dict[str, Any] = Field(default_factory=dict)
    use_ai: bool = True


class SenderPrepareRequest(BaseModel):
    lead: Dict[str, Any] = Field(default_factory=dict)
    subject: str = ""
    body: str = ""
    require_approval: bool = True
    allow_risky: bool = False
    sending_paused: bool = False
    replies_synced: bool = True
    sender_domain: str = ""
    company_domain: str = ""
    booking_url: str = ""
    allowed_domains: List[str] = Field(default_factory=list)
    allowed_phones: List[str] = Field(default_factory=list)


class AnalystSummaryRequest(BaseModel):
    sent: int = 0
    replied: int = 0
    bounced: int = 0
    meetings: int = 0
    pending_approval: int = 0
