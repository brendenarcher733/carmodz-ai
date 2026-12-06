# tests/test_build_from_preview.py
#
# POST /api/builds/from-preview — the account gate on the anonymous plan
# preview saves the exact plan the visitor already saw, without a second
# generation, and still respects the free-tier build limit.

import pytest

from conftest import make_user, login, auth_headers
from core.config import settings
from models.build import Build
from models.recommendation import Recommendation
from tests.test_plans_preview import PAYLOAD


@pytest.fixture(autouse=True)
def no_real_ai(monkeypatch):
    monkeypatch.setattr(settings, "anthropic_api_key", "")
    monkeypatch.setattr(settings, "openai_api_key", "")


def _preview(client):
    resp = client.post("/api/plans/preview", json=PAYLOAD)
    assert resp.status_code == 200
    return resp.json()


def _headers(client, db, email="user@example.com"):
    make_user(db, email=email)
    return auth_headers(login(client, email, "CorrectHorse9"))


def test_saves_the_previewed_plan_as_a_ready_build(client, db):
    plan = _preview(client)
    headers = _headers(client, db)

    resp = client.post("/api/builds/from-preview", json={"build": PAYLOAD, "plan": plan}, headers=headers)

    assert resp.status_code == 201, resp.text
    build = db.query(Build).one()
    assert build.status == "ready"
    assert build.job_id is None  # nothing enqueued — no second generation
    saved = [r.name for r in db.query(Recommendation).filter_by(build_id=build.id).order_by(Recommendation.id)]
    assert saved == [m["name"] for m in plan["mods"]]

    plan_resp = client.get(f"/api/builds/{build.id}/plan", headers=headers)
    assert plan_resp.status_code == 200
    assert len(plan_resp.json()["mods"]) == len(plan["mods"])


def test_requires_auth(client, db):
    plan = _preview(client)
    resp = client.post("/api/builds/from-preview", json={"build": PAYLOAD, "plan": plan})
    assert resp.status_code == 401
    assert db.query(Build).count() == 0


def test_free_build_limit_still_applies(client, db, monkeypatch):
    monkeypatch.setattr(settings, "enforce_usage_limits", True)
    plan = _preview(client)
    headers = _headers(client, db)

    first = client.post("/api/builds/from-preview", json={"build": PAYLOAD, "plan": plan}, headers=headers)
    second = client.post("/api/builds/from-preview", json={"build": PAYLOAD, "plan": plan}, headers=headers)

    assert first.status_code == 201
    assert second.status_code == 403
    assert db.query(Build).count() == 1


def test_rejects_oversized_plan(client, db):
    plan = _preview(client)
    plan["mods"] = plan["mods"] * 40
    headers = _headers(client, db)

    resp = client.post("/api/builds/from-preview", json={"build": PAYLOAD, "plan": plan}, headers=headers)

    assert resp.status_code == 422
    assert db.query(Build).count() == 0
