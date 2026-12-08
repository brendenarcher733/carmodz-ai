# tests/test_magic_link.py
#
# Passwordless sign-in from the plan page's account gate: request a link
# (optionally carrying the anonymous preview plan), open it, land signed in
# with the plan saved to the garage.

from datetime import datetime, timedelta

import pytest

from conftest import make_user
from core.config import settings
from models.build import Build
from models.recommendation import Recommendation
from models.user import MagicLinkRequest, User
from routers import auth as auth_router
from tests.test_plans_preview import PAYLOAD


@pytest.fixture(autouse=True)
def no_real_ai(monkeypatch):
    monkeypatch.setattr(settings, "anthropic_api_key", "")
    monkeypatch.setattr(settings, "openai_api_key", "")


@pytest.fixture
def sent(monkeypatch):
    """Captures (email, raw_token, plan) instead of sending a real email."""
    outbox = []
    monkeypatch.setattr(auth_router, "_send_magic_link_email",
                        lambda email, raw, plan: outbox.append((email, raw, plan)))
    return outbox


def _preview(client):
    resp = client.post("/api/plans/preview", json=PAYLOAD)
    assert resp.status_code == 200
    return resp.json()


def test_new_visitor_gets_account_and_saved_plan(client, db, sent):
    plan = _preview(client)
    resp = client.post("/api/auth/magic-link", json={"email": " New@Example.com ", "build": PAYLOAD, "plan": plan})
    assert resp.status_code == 202
    assert db.query(User).count() == 0          # no account until the link is opened
    (email, token, _), = sent
    assert email == "new@example.com"

    resp = client.post("/api/auth/magic-link/verify", json={"token": token})

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["access_token"] and body["user"]["email"] == "new@example.com"
    user = db.query(User).one()
    assert user.email_verified is True
    build = db.query(Build).one()
    assert body["build_id"] == build.id and build.user_id == user.id and build.status == "ready"
    names = [r.name for r in db.query(Recommendation).filter_by(build_id=build.id).order_by(Recommendation.id)]
    assert names == [m["name"] for m in plan["mods"]]


def test_existing_user_signs_in_without_duplicate_account(client, db, sent):
    existing = make_user(db, email="old@example.com")
    client.post("/api/auth/magic-link", json={"email": "old@example.com"})
    (_, token, plan), = sent
    assert plan is None

    resp = client.post("/api/auth/magic-link/verify", json={"token": token})

    assert resp.status_code == 200
    assert resp.json()["user"]["id"] == existing.id
    assert resp.json()["build_id"] is None
    assert db.query(User).count() == 1


def test_link_is_single_use(client, db, sent):
    client.post("/api/auth/magic-link", json={"email": "a@example.com"})
    token = sent[0][1]
    assert client.post("/api/auth/magic-link/verify", json={"token": token}).status_code == 200
    again = client.post("/api/auth/magic-link/verify", json={"token": token})
    assert again.status_code == 400 and "already been used" in again.json()["detail"]


def test_expired_link_rejected(client, db, sent):
    client.post("/api/auth/magic-link", json={"email": "a@example.com"})
    row = db.query(MagicLinkRequest).one()
    row.expires_at = datetime.utcnow() - timedelta(minutes=1)
    db.commit()
    resp = client.post("/api/auth/magic-link/verify", json={"token": sent[0][1]})
    assert resp.status_code == 400
    assert db.query(User).count() == 0


def test_bad_token_rejected(client, db):
    resp = client.post("/api/auth/magic-link/verify", json={"token": "nope"})
    assert resp.status_code == 400


def test_free_limit_still_signs_in_but_flags_it(client, db, sent, monkeypatch):
    monkeypatch.setattr(settings, "enforce_usage_limits", True)
    user = make_user(db, email="full@example.com")
    db.add(Build(user_id=user.id, title="t", year=2020, make="Honda", model="Civic",
                 budget=1000, goal="g", experience="intermediate"))
    db.commit()
    plan = _preview(client)
    client.post("/api/auth/magic-link", json={"email": "full@example.com", "build": PAYLOAD, "plan": plan})

    resp = client.post("/api/auth/magic-link/verify", json={"token": sent[0][1]})

    assert resp.status_code == 200
    assert resp.json()["build_limit_hit"] is True and resp.json()["build_id"] is None
    assert db.query(Build).count() == 1


def test_plan_without_build_rejected(client, db, sent):
    plan = _preview(client)
    resp = client.post("/api/auth/magic-link", json={"email": "a@example.com", "plan": plan})
    assert resp.status_code == 422
    assert sent == []


def test_invalid_email_rejected(client, db, sent):
    resp = client.post("/api/auth/magic-link", json={"email": "not-an-email"})
    assert resp.status_code == 422
    assert sent == []
