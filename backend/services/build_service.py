# services/build_service.py
# Business logic for build CRUD operations

import logging
from datetime import datetime

from sqlalchemy.orm import Session
from models.build import Build, BuildCreate
from models.user import User
from models.recommendation import Recommendation, EvaluatedModRecommendation, ModPlan
from services.ai_service import _SHORT_TEXT_FIELD_LIMITS, _clean_short_text, _MAX_SEARCH_TERMS, _MAX_SEARCH_TERM_LEN
from services.mock_ai import build_mod_plan
from services.billing_service import enforce_build_limit
from services.vehicle_service import VehicleCheckStatus, check_vehicle
from fastapi import HTTPException

logger = logging.getLogger(__name__)


def create_build(db: Session, data: BuildCreate, user: User) -> Build:
    """Creates the build row only. Recommendation generation is no longer
    inline here — it used to block this call for 25-45s on a Claude
    round-trip. The router enqueues the async job (workers/recommendation_worker.py)
    right after this returns and stores the resulting job_id on the build.

    Vehicle catalog check runs here, before the row is written. Nothing is
    rejected: an unknown vehicle, or a known model in a year outside its
    verified ranges, is created with vehicle_verified=False (see
    models/build.py). The catalog's ranges mark where we have verified data,
    not every year a car was built — e.g. Civic Si is verified for 2022+ only,
    and rejecting a 2017 Si sent real owners to an error after the whole
    planner. Same rule as the anonymous preview path (routers/plans.py)."""
    enforce_build_limit(db, user)

    check = check_vehicle(db, data.make, data.model, data.year)

    build = Build(
        user_id=user.id,
        title=data.title,
        year=data.year,
        make=data.make,
        model=data.model,
        budget=data.budget,
        goal=data.goal,
        experience=data.experience,
        categories=data.categories,
        is_daily=int(data.is_daily),
        notes=data.notes,
        status="pending",
        vehicle_verified=check.status is VehicleCheckStatus.VERIFIED,
    )
    db.add(build)
    db.commit()
    db.refresh(build)
    return build


def persist_recommendations(db: Session, build: Build, mods: list[EvaluatedModRecommendation]) -> None:
    """Shared by the async worker (freshly generated mods) and
    save_preview_build (mods from an anonymous preview the visitor already saw)."""
    for mod in mods:
        db.add(Recommendation(
            build_id=build.id,
            name=mod.name,
            category=mod.category,
            price_min=mod.price_min,
            price_max=mod.price_max,
            difficulty=mod.difficulty,
            stage=mod.stage,
            priority=mod.priority,
            why=mod.why,
            impact=mod.impact,
            compatibility_note=mod.compatibility_note,
            tradeoff=mod.tradeoff,
            suggested_search_terms=mod.suggested_search_terms,
            # getattr, not mod.fitment_status — a plain (pre-Phase-2)
            # ModRecommendation has no fitment fields at all; this function
            # accepts either and falls back to the same honest "unknown"
            # default the DB column itself backfills to.
            fitment_status=getattr(mod, "fitment_status", "unknown"),
            fitment_reason=getattr(mod, "fitment_reason", None),
            fitment_source=getattr(mod, "fitment_source", None),
        ))


# A real generated plan is ~5-12 mods; this only bounds a hand-crafted body.
MAX_SAVED_PREVIEW_MODS = 30


def save_preview_build(db: Session, data: BuildCreate, plan: ModPlan, user: User) -> Build:
    """Saves a plan the visitor already generated (and saw) anonymously via
    POST /api/plans/preview into their new garage — no second AI call, and
    the saved plan is exactly the one shown. Goes through create_build, so
    the free-tier build limit and catalog check apply exactly as for a
    normal build; the row is then marked ready instead of enqueued."""
    build = create_build(db, data, user)
    persist_recommendations(db, build, plan.mods)
    build.status = "ready"
    build.used_mock_fallback = plan.used_mock_fallback
    build.status_updated_at = datetime.utcnow()
    db.commit()
    db.refresh(build)
    return build


def retry_build_generation(db: Session, build_id: int, user_id: int) -> Build:
    """Resets a failed build back to pending so the router can enqueue a
    fresh job. Only meaningful from status='failed' — retrying a build
    that's already 'ready' (even via mock fallback) would silently throw
    away its existing, valid recommendations for no reason."""
    build = get_build(db, build_id, user_id)
    if build.status not in ("failed",):
        raise HTTPException(
            status_code=409,
            detail=f"Build {build_id} is '{build.status}', not 'failed' — nothing to retry",
        )
    build.status = "pending"
    build.error_message = None
    db.commit()
    db.refresh(build)
    return build


def get_build(db: Session, build_id: int, user_id: int) -> Build:
    build = db.query(Build).filter(Build.id == build_id, Build.user_id == user_id).first()
    if not build:
        raise HTTPException(status_code=404, detail=f"Build {build_id} not found")
    return build


def get_all_builds(db: Session, user_id: int, skip: int = 0, limit: int = 50) -> list[Build]:
    return (
        db.query(Build)
        .filter(Build.user_id == user_id)
        .order_by(Build.created_at.desc())
        .offset(skip)
        .limit(limit)
        .all()
    )


def toggle_favourite(db: Session, build_id: int, user_id: int) -> Build:
    build = get_build(db, build_id, user_id)
    build.is_favourite = not build.is_favourite
    db.commit()
    db.refresh(build)
    return build


def get_garage_stats(db: Session, user_id: int) -> dict:
    from sqlalchemy import func

    builds = db.query(Build).filter(Build.user_id == user_id).all()
    if not builds:
        return {
            "total_builds": 0, "total_budget": 0, "avg_budget": 0,
            "favourites": 0, "top_make": None, "top_goal": None,
            "total_mods": 0, "avg_mods_per_build": 0,
        }

    total_budget = sum(b.budget for b in builds)
    make_counts: dict[str, int] = {}
    goal_counts: dict[str, int] = {}
    for b in builds:
        make_counts[b.make] = make_counts.get(b.make, 0) + 1
        goal_counts[b.goal] = goal_counts.get(b.goal, 0) + 1

    build_ids = [b.id for b in builds]
    total_mods = (
        db.query(func.count(Recommendation.id))
        .filter(Recommendation.build_id.in_(build_ids))
        .scalar() or 0
    )

    return {
        "total_builds":       len(builds),
        "total_budget":       round(total_budget, 2),
        "avg_budget":         round(total_budget / len(builds), 2),
        "favourites":         sum(1 for b in builds if getattr(b, 'is_favourite', False)),
        "top_make":           max(make_counts, key=make_counts.get),
        "top_goal":           max(goal_counts, key=goal_counts.get),
        "total_mods":         total_mods,
        "avg_mods_per_build": round(total_mods / len(builds), 1),
    }


def delete_build(db: Session, build_id: int, user_id: int) -> None:
    build = get_build(db, build_id, user_id)
    db.delete(build)
    db.commit()


def get_build_plan(db: Session, build_id: int, user_id: int):
    build = get_build(db, build_id, user_id)

    if build.status in ("pending", "generating"):
        # 425 Too Early — the right status code for "this isn't a 404, it's
        # not a 500, the resource is real and just isn't ready yet; the
        # client should retry." That's exactly what the frontend's poller does.
        raise HTTPException(
            status_code=425,
            detail=f"Build {build_id} recommendations are still {build.status} — poll /status and retry",
        )
    if build.status == "failed":
        raise HTTPException(
            status_code=500,
            detail=build.error_message or f"Build {build_id} generation failed",
        )

    recs = db.query(Recommendation).filter(Recommendation.build_id == build_id).all()
    # Re-validating stored rows through EvaluatedModRecommendation on every
    # read must never crash on a value that was already persisted — found
    # live: a build whose "why" was saved at 241 chars (over the current
    # 220-char limit, from before/outside the generation path's own
    # sanitize step) made this endpoint 500 on every single load, forever,
    # with no way to self-heal. Reusing ai_service's own write-path limits
    # here closes that: any already-stored or future row gets the same
    # truncation on the way out that new AI output already gets on the way in.
    mods = [
        EvaluatedModRecommendation(
            name=r.name, category=r.category,
            price_min=r.price_min, price_max=r.price_max,
            difficulty=r.difficulty, stage=r.stage, priority=r.priority,
            why=_clean_short_text(r.why, _SHORT_TEXT_FIELD_LIMITS["why"]),
            impact=_clean_short_text(r.impact or "", _SHORT_TEXT_FIELD_LIMITS["impact"]),
            compatibility_note=_clean_short_text(r.compatibility_note or "", _SHORT_TEXT_FIELD_LIMITS["compatibility_note"]),
            tradeoff=_clean_short_text(r.tradeoff or "", _SHORT_TEXT_FIELD_LIMITS["tradeoff"]),
            suggested_search_terms=[
                t.strip()[:_MAX_SEARCH_TERM_LEN] for t in (r.suggested_search_terms or []) if isinstance(t, str) and t.strip()
            ][:_MAX_SEARCH_TERMS],
            fitment_status=r.fitment_status or "unknown",
            fitment_reason=r.fitment_reason, fitment_source=r.fitment_source,
            id=r.id, completed=r.completed, completed_at=r.completed_at,
            completed_by=r.completed_by, completion_note=r.completion_note,
        )
        for r in recs
    ]

    build_data = BuildCreate(
        title=build.title, year=build.year, make=build.make, model=build.model,
        budget=build.budget, goal=build.goal, experience=build.experience,
        categories=build.categories or [], is_daily=bool(build.is_daily), notes=build.notes or "",
    )

    plan = build_mod_plan(build_id, build_data, mods, vehicle_verified=build.vehicle_verified)
    plan.used_mock_fallback = build.used_mock_fallback
    return plan
