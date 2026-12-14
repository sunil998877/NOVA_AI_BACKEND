from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field


class DiscoveryRequest(BaseModel):
    organization_id: int
    campaign_id: Optional[int] = None
    industries: List[str] = Field(default_factory=list)
    countries: List[str] = Field(default_factory=list)
    regions: List[str] = Field(default_factory=list)
    keywords: List[str] = Field(default_factory=list)
    categories: List[str] = Field(default_factory=list)
    excluded_industries: List[str] = Field(default_factory=list)
    excluded_companies: List[str] = Field(default_factory=list)
    providers: List[str] = Field(default_factory=lambda: ["osm"])
    provider_secrets: Dict[str, Dict[str, str]] = Field(default_factory=dict)
    provider_settings: Dict[str, Dict[str, Any]] = Field(default_factory=dict)
    limit: int = 10
    dry_run: bool = True


class ProfileRequest(BaseModel):
    company_name: str = ""
    website: str
    domain: str = ""
    hiring_keywords: List[str] = Field(default_factory=list)


class DecisionMakerRequest(BaseModel):
    company_name: str = ""
    domain: str = ""
    website: str = ""
    target_titles: List[str] = Field(default_factory=list)
    max_contacts: int = 3
    contact_sources: List[str] = Field(default_factory=lambda: ["website", "schema", "ats"])
    provider_secrets: Dict[str, Dict[str, str]] = Field(default_factory=dict)


class EnrichVerifyRequest(BaseModel):
    company_name: str = ""
    domain: str = ""
    website: str = ""
    company_size: str = ""
    contacts: List[Dict[str, Any]] = Field(default_factory=list)
    verify_email: bool = True
    enrich_phone: bool = False
    provider_secrets: Dict[str, Dict[str, str]] = Field(default_factory=dict)


class QualifyRequest(BaseModel):
    company: Dict[str, Any]
    profile: Dict[str, Any] = Field(default_factory=dict)
    signals: List[Dict[str, Any]] = Field(default_factory=list)
    contact: Optional[Dict[str, Any]] = None
    icp: Dict[str, Any] = Field(default_factory=dict)
    product: Dict[str, Any] = Field(default_factory=dict)
    rules: Dict[str, Any] = Field(default_factory=dict)
    min_score: int = 60
    use_ai: bool = True


class WebsiteAnalyzeRequest(BaseModel):
    website_url: str
    company_name: str = ""


class PipelineRunRequest(BaseModel):
    organization_id: int
    campaign_id: int
    company_info: Dict[str, Any] = Field(default_factory=dict)
    icp_config: Dict[str, Any] = Field(default_factory=dict)
    signals_contact_config: Dict[str, Any] = Field(default_factory=dict)
    outreach_config: Dict[str, Any] = Field(default_factory=dict)
    providers: List[str] = Field(default_factory=lambda: ["osm"])
    provider_secrets: Dict[str, Dict[str, str]] = Field(default_factory=dict)
    provider_settings: Dict[str, Dict[str, Any]] = Field(default_factory=dict)
    suppressed_domains: List[str] = Field(default_factory=list)
    target_count: int = 10
    min_qualification_score: int = 60
    dry_run: bool = True
    auto_import: bool = False
    nova_api_key: str = ""
    nova_backend_url: str = ""
