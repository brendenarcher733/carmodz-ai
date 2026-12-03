# models/build.py
# SQLAlchemy ORM model + Pydantic schemas for Build

from datetime import datetime
from sqlalchemy import Column, Integer, String, Float, JSON, DateTime, Text, Boolean, ForeignKey
from sqlalchemy.orm import relationship
from core.database import Base
from pydantic import BaseModel, Field, field_validator
from typing import Optional


# ── ORM Model ─────────────────────────────────────────────────────────────────

class Build(Base):
    __tablename__ = "builds"

    id            = Column(Integer, primary_key=True, index=True)
    user_id       = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    title         = Column(String(200), nullable=False)
    year          = Column(Integer, nullable=False)
    make          = Column(String(100), nullable=False)
    model         = Column(String(100), nullable=False)
    budget        = Column(Float, nullable=False)
    goal          = Column(String(200), nullable=False)
    experience    = Column(String(50), nullable=False)   # beginner|intermediate|advanced
    categories    = Column(JSON, default=list)           # ["performance", "sound", ...]
    is_daily      = Column(Integer, default=1)           # 1=daily, 0=project car
    is_favourite  = Column(Boolean, default=False)
    notes         = Column(Text, default="")

    # Set by services/build_service.create_build via services/vehicle_service
    # at creation time — True only if this exact year/make/model matched a
    # VehicleModel's verified production range. False covers BOTH "not yet in
    # the catalog" and (for rows created before this column existed) "never
    # checked" — see the migration's server_default. Never set True without
    # an actual catalog match; see AI_service's prompt-disclaimer wiring for
    # why this can't be silently assumed true.
    vehicle_verified = Column(Boolean, nullable=False, default=False)
    created_at    = Column(DateTime, default=datetime.utcnow)
    updated_at    = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    # Async recommendation-generation job tracking. status_updated_at is set
    # explicitly by application code every time `status` changes — it
    # deliberately does NOT use SQLAlchemy's onupdate=, which would bump it
    # on *any* row update (e.g. toggling is_favourite) and corrupt the cron
    # reaper's "how long has this actually been stuck in generating" check.
    status            = Column(String(20), default="pending")  # pending|generating|ready|failed
    job_id            = Column(String(64), nullable=True)
    used_mock_fallback = Column(Boolean, default=False)
    error_message     = Column(Text, nullable=True)
    status_updated_at = Column(DateTime, default=datetime.utcnow)

    stage_messages = Column(JSON, default=dict)  # {1: "message...", 2: "message..."}

    # One build → many recommendations
    recommendations = relationship("Recommendation", back_populates="build",
                                   cascade="all, delete-orphan")

    def __repr__(self):
        return f"<Build id={self.id} {self.year} {self.make} {self.model}>"


# ── Pydantic Schemas ───────────────────────────────────────────────────────────

class BuildCreate(BaseModel):
    title:      str        = Field(..., min_length=1, max_length=200)
    # Next model year goes on sale during the current calendar year.
    year:       int        = Field(..., ge=1950, le=datetime.now().year + 1)
    make:       str        = Field(..., min_length=1, max_length=100)
    model:      str        = Field(..., min_length=1, max_length=100)
    budget:     float      = Field(..., gt=0, le=10_000_000)
    goal:       str        = Field(..., min_length=1, max_length=200)
    experience: str        = Field(..., pattern="^(beginner|intermediate|advanced)$")
    categories: list[str]  = Field(default=[], max_length=10)
    is_daily:   bool       = Field(default=True)
    notes:      str        = Field(default="", max_length=2000)

    class Config:
        json_schema_extra = {
            "example": {
                "title":      "JDM Street Build",
                "year":       2020,
                "make":       "Toyota",
                "model":      "Supra",
                "budget":     8000,
                "goal":       "street performance",
                "experience": "intermediate",
                "categories": ["performance", "sound", "handling"],
                "is_daily":   False,
                "notes":      "Want to hit 400whp eventually"
            }
        }


class BuildResponse(BaseModel):
    id:           int
    title:        str
    year:         int
    make:         str
    model:        str
    budget:       float
    goal:         str
    experience:   str
    categories:   list[str]
    is_daily:     bool
    is_favourite: bool = False
    notes:        str
    created_at:   datetime
    updated_at:   datetime

    # True only if this year/make/model matched the vehicle catalog at
    # creation time — see models/build.py's Build.vehicle_verified.
    vehicle_verified: bool = False

    # Job tracking — lets the frontend know whether recommendations are ready
    # to fetch yet, and whether they came from the real AI or the mock
    # fallback (used_mock_fallback exists so a degraded result is disclosed,
    # never silently passed off as a normal AI-generated plan).
    status:             str = "ready"
    job_id:             Optional[str] = None
    used_mock_fallback: bool = False
    error_message:      Optional[str] = None

    # Per-stage LLM-generated transition messages (see
    # routers/builds.py's complete_recommendation), keyed by stage number
    # as a string. Maps straight off Build.stage_messages via
    # from_attributes — without this, a message generated in one session
    # would vanish on the next page load even though it's correctly
    # persisted, since nothing else exposes this column to the frontend.
    stage_messages: dict[str, str] = Field(default_factory=dict)

    @field_validator("stage_messages", mode="before")
    @classmethod
    def _null_stage_messages_to_empty_dict(cls, v):
        # Every build that existed before this column was added has it
        # stored as SQL NULL, not {} — confirmed live: validating that
        # straight against dict[str, str] 500s GET /api/builds/{id} for
        # every single pre-existing build. None here means "no messages
        # yet", same as an empty dict, not a data problem.
        return v if v is not None else {}

    class Config:
        from_attributes = True


class BuildStatusResponse(BaseModel):
    """Lightweight payload for polling — avoids shipping the full build
    (categories, notes, etc.) on every 1.5s poll tick."""
    id:                 int
    status:             str
    job_id:             Optional[str] = None
    used_mock_fallback: bool = False
    error_message:      Optional[str] = None

    class Config:
        from_attributes = True
