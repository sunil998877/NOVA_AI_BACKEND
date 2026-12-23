# Licensing and Clean-Room Attribution

This directory (`Backend/prospecting_service`) is an independent, clean-room Python implementation built for NOVA AI (`ISC` license) to provide modular B2B company discovery, website profiling, buying signal detection, decision-maker extraction, contact enrichment, email verification, and ICP qualification.

## Relationship to Sellbird (`ethanplusai/sellbird`)

Sellbird v0.4.0+ is distributed under `AGPL-3.0-only`. To comply with `AGPL-3.0-only` obligations and avoid introducing copyleft source-disclosure requirements into NOVA AI's network-accessible platform:
- No `AGPL-3.0-only` source files from `ethanplusai/sellbird` are copied or linked into this service.
- All modules in `Backend/prospecting_service` are independently authored using permissive standard dependencies (`fastapi`, `uvicorn`, `pydantic`, `httpx`, `beautifulsoup4`, `dnspython`, `aiosmtplib`) and documented public or licensed third-party APIs (OpenStreetMap Overpass/Nominatim, Serper, TinyFish, DataForSEO, Apollo, Hunter, Reoon, ZeroBounce, public ATS JSON feeds).
