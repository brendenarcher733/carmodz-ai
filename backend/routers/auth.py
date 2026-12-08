# routers/auth.py
# Authentication endpoints: signup, login, logout, refresh, me,
# email verification, forgot/reset password.

import logging
import re
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from sqlalchemy.orm import Session

from core import analytics
from core.config import settings
from core.database import get_db
from core.email import send_email
from core.email_templates import action_email
from core.security import (
    hash_password, verify_password, create_access_token, decode_access_token,
    generate_opaque_token, hash_opaque_token,
    REFRESH_TOKEN_TTL_DAYS, EMAIL_VERIFICATION_TTL_HOURS, PASSWORD_RESET_TTL_HOURS,
)
from core.rate_limit import RateLimiter
from pydantic import BaseModel, Field, field_validator

from models.build import BuildCreate
from models.recommendation import ModPlan
from services.build_service import save_preview_build, MAX_SAVED_PREVIEW_MODS
from models.user import (
    User, RefreshToken, ActionToken, MagicLinkRequest,
    UserCreate, UserLogin, UserResponse, Token,
    ForgotPasswordRequest, ResetPasswordRequest, VerifyEmailRequest,
)

router  = APIRouter(prefix="/api/auth", tags=["Auth"])
bearer  = HTTPBearer(auto_error=False)
logger  = logging.getLogger(__name__)

# Brute-force protection: existing limits on the endpoints that were already
# here, plus new ones sized to each new endpoint's actual abuse profile.
login_rate_limit               = RateLimiter(times=10, seconds=300,  scope="login")
signup_rate_limit              = RateLimiter(times=5,  seconds=300,  scope="signup")
refresh_rate_limit             = RateLimiter(times=30, seconds=3600, scope="refresh")
logout_rate_limit              = RateLimiter(times=20, seconds=300,  scope="logout")
# Forgot-password is the classic email-bombing vector — kept deliberately tight.
forgot_password_rate_limit     = RateLimiter(times=3,  seconds=3600, scope="forgot-password")
reset_password_rate_limit      = RateLimiter(times=5,  seconds=3600, scope="reset-password")
resend_verification_rate_limit = RateLimiter(times=3,  seconds=3600, scope="resend-verification")
verify_email_rate_limit        = RateLimiter(times=10, seconds=3600, scope="verify-email")
# Sends a real email per call, like forgot-password.
magic_link_rate_limit          = RateLimiter(times=5,  seconds=3600, scope="magic-link")
magic_link_verify_rate_limit   = RateLimiter(times=10, seconds=3600, scope="magic-link-verify")

# Long enough to survive "I'll check my email later" — the link also carries
# the plan the visitor generated. Single-use, like every other emailed link.
MAGIC_LINK_TTL_HOURS = 24


# ── Dependency: current user from access token ─────────────────────────────────

def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(bearer),
    db: Session = Depends(get_db),
) -> User:
    if not credentials:
        raise HTTPException(status_code=401, detail="Not authenticated")
    user_id = decode_access_token(credentials.credentials)
    if not user_id:
        raise HTTPException(status_code=401, detail="Invalid or expired token")
    user = db.query(User).filter(User.id == user_id, User.is_active == True).first()
    if not user:
        raise HTTPException(status_code=401, detail="User not found")
    return user


def get_current_user_optional(
    credentials: HTTPAuthorizationCredentials = Depends(bearer),
    db: Session = Depends(get_db),
) -> User | None:
    """Same decode logic as get_current_user, but never raises — for
    endpoints that work fine unauthenticated (the Mod Advisor chat) but
    should still attribute the request to a user when one is logged in.
    Any problem with the token (missing, expired, unknown user) just means
    "anonymous," not a 401."""
    if not credentials:
        return None
    user_id = decode_access_token(credentials.credentials)
    if not user_id:
        return None
    return db.query(User).filter(User.id == user_id, User.is_active == True).first()


def require_admin(current_user: User = Depends(get_current_user)) -> User:
    """Gate for /api/admin/*. Same shape as require_verified_email, but a
    hard requirement rather than a config-driven one — there's no soft-gate
    story for admin data the way there is for a feature like billing."""
    if not current_user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    return current_user


def require_verified_email(feature_key: str):
    """Dependency factory for gating a *specific* endpoint behind email
    verification, without hard-coding that requirement into the auth system
    itself. Enforcement is entirely config-driven
    (EMAIL_VERIFICATION_REQUIRED_FEATURES in core/config.py) — wiring a new
    endpoint with Depends(require_verified_email("builds.create")) has zero
    effect until "builds.create" is actually added to that env var. No
    endpoint uses this today; it's infrastructure for features like billing,
    premium subscriptions, or public build-sharing that don't exist yet, so
    there's nothing current worth gating without a product decision this
    session isn't making unilaterally.

    Usage: replace `Depends(get_current_user)` with
    `Depends(require_verified_email("some.feature.key"))` on the endpoint
    that should be gated.
    """
    def dependency(current_user: User = Depends(get_current_user)) -> User:
        if (
            feature_key in settings.email_verification_required_features
            and not current_user.email_verified
        ):
            raise HTTPException(
                status_code=403,
                detail="Please verify your email address to use this feature.",
            )
        return current_user
    return dependency


# ── Cookie helpers ──────────────────────────────────────────────────────────────
# SameSite=None + Secure is required for the cookie to survive the real
# cross-origin Vercel<->Railway split in production; that combination
# requires HTTPS, which local dev doesn't have, so dev falls back to
# SameSite=Lax (still sent, since frontend+backend are both on `localhost`,
# just different ports — same registrable domain, which is what SameSite
# actually keys on). Mirrors the existing `if settings.is_production`
# pattern already used for HSTS/docs visibility in main.py.

REFRESH_COOKIE_NAME = "refresh_token"
REFRESH_COOKIE_PATH = "/api/auth"


def _set_refresh_cookie(response: Response, raw_token: str) -> None:
    response.set_cookie(
        key=REFRESH_COOKIE_NAME,
        value=raw_token,
        max_age=REFRESH_TOKEN_TTL_DAYS * 24 * 3600,
        path=REFRESH_COOKIE_PATH,
        httponly=True,
        secure=settings.is_production,
        samesite="none" if settings.is_production else "lax",
    )


def _clear_refresh_cookie(response: Response) -> None:
    response.delete_cookie(
        key=REFRESH_COOKIE_NAME,
        path=REFRESH_COOKIE_PATH,
        httponly=True,
        secure=settings.is_production,
        samesite="none" if settings.is_production else "lax",
    )


# ── Session issuance (shared by signup + login) ─────────────────────────────────

def _issue_session(db: Session, user: User, request: Request, response: Response) -> Token:
    raw_refresh = generate_opaque_token()
    raw_csrf    = generate_opaque_token()

    db.add(RefreshToken(
        user_id=user.id,
        token_hash=hash_opaque_token(raw_refresh),
        csrf_token_hash=hash_opaque_token(raw_csrf),
        user_agent=(request.headers.get("user-agent") or "")[:500],
        expires_at=datetime.utcnow() + timedelta(days=REFRESH_TOKEN_TTL_DAYS),
    ))
    db.commit()

    _set_refresh_cookie(response, raw_refresh)

    return Token(
        access_token=create_access_token(user.id),
        csrf_token=raw_csrf,
        user=UserResponse.model_validate(user),
    )


def _verify_csrf_header(request: Request, refresh_row: RefreshToken) -> None:
    presented = request.headers.get("x-csrf-token", "")
    if not presented or hash_opaque_token(presented) != refresh_row.csrf_token_hash:
        raise HTTPException(status_code=403, detail="Invalid or missing CSRF token")


# ── Email content ────────────────────────────────────────────────────────────────

def _send_verification_email(user: User, raw_token: str) -> None:
    link = f"{settings.frontend_url}/verify-email?token={raw_token}"
    text, html = action_email(
        preheader="Confirm your email to finish setting up CarModz AI.",
        heading="Confirm your email",
        paragraphs=[f"Hi {user.name}, tap below to confirm this is your email address."],
        button_label="Confirm email",
        url=link,
        footnote=f"This link expires in {EMAIL_VERIFICATION_TTL_HOURS} hours. Didn't create an account? You can ignore this email.",
    )
    send_email(to=user.email, subject="Confirm your CarModz AI email", text=text, html=html)


def _send_reset_email(user: User, raw_token: str) -> None:
    link = f"{settings.frontend_url}/reset-password?token={raw_token}"
    text, html = action_email(
        preheader="Reset your CarModz AI password.",
        heading="Reset your password",
        paragraphs=[f"Hi {user.name}, someone asked to reset the password for this account. If that was you, tap below."],
        button_label="Choose a new password",
        url=link,
        footnote=(f"This link works once and expires in {PASSWORD_RESET_TTL_HOURS} hour(s). "
                  "Didn't ask for this? Ignore this email — your password won't change."),
    )
    send_email(to=user.email, subject="Reset your CarModz AI password", text=text, html=html)


def _create_action_token(db: Session, user: User, purpose: str, ttl_hours: int) -> str:
    raw = generate_opaque_token()
    db.add(ActionToken(
        user_id=user.id,
        token_hash=hash_opaque_token(raw),
        purpose=purpose,
        expires_at=datetime.utcnow() + timedelta(hours=ttl_hours),
    ))
    db.commit()
    return raw


def _consume_action_token(db: Session, raw_token: str, purpose: str) -> User:
    """Look up, validate, and mark-used an action token in one place —
    shared by verify-email and reset-password so the single-use/expiry
    semantics can't drift between the two."""
    row = (
        db.query(ActionToken)
        .filter(
            ActionToken.token_hash == hash_opaque_token(raw_token),
            ActionToken.purpose == purpose,
        )
        .first()
    )
    if row is None:
        raise HTTPException(status_code=400, detail="This link is invalid.")
    if row.used_at is not None:
        raise HTTPException(status_code=400, detail="This link has already been used.")
    if row.expires_at < datetime.utcnow():
        raise HTTPException(status_code=400, detail="This link has expired. Please request a new one.")

    row.used_at = datetime.utcnow()
    db.commit()

    user = db.query(User).filter(User.id == row.user_id).first()
    if user is None:
        raise HTTPException(status_code=400, detail="This link is no longer valid.")
    return user


# ── Endpoints ─────────────────────────────────────────────────────────────────

@router.post("/signup", response_model=Token, status_code=201, dependencies=[Depends(signup_rate_limit)])
def signup(data: UserCreate, request: Request, response: Response, db: Session = Depends(get_db)):
    """Create a new account, send a verification email, and return a session.
    Verification is a soft gate today — the account is fully usable
    immediately (see require_verified_email() above for why, and how that
    can change later without touching this endpoint)."""
    existing = db.query(User).filter(User.email == data.email).first()
    if existing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with this email already exists",
        )
    user = User(
        name          = data.name,
        email         = data.email,
        password_hash = hash_password(data.password),
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    verify_token = _create_action_token(db, user, "verify_email", EMAIL_VERIFICATION_TTL_HOURS)
    try:
        _send_verification_email(user, verify_token)
    except Exception:
        # Non-fatal — the account is fully usable without a verified email
        # (see require_verified_email() above). Logged, not silent: an email
        # outage here should be visible in Railway logs even though it no
        # longer blocks signup.
        logger.warning("Failed to send verification email to user %s", user.id, exc_info=True)

    analytics.identify(user.id, {"email": user.email, "name": user.name})
    analytics.capture(user.id, "user_signed_up")

    return _issue_session(db, user, request, response)


@router.post("/login", response_model=Token, dependencies=[Depends(login_rate_limit)])
def login(data: UserLogin, request: Request, response: Response, db: Session = Depends(get_db)):
    """Authenticate and return a new session."""
    user = db.query(User).filter(User.email == data.email.strip().lower()).first()
    if not user or not verify_password(data.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect email or password",
        )
    if not user.is_active:
        raise HTTPException(status_code=403, detail="Account disabled")
    if settings.require_email_verification_to_login and not user.email_verified:
        # The blanket hard-gate switch — off by default (see core/config.py).
        raise HTTPException(
            status_code=403,
            detail="Please verify your email before logging in. Check your inbox, or request a new link.",
        )

    # Read before overwriting — this is what distinguishes a first-ever login
    # (never set) from a returning user (already set once before).
    is_returning = user.last_login_at is not None
    user.last_login_at = datetime.utcnow()
    db.commit()

    # This request began anonymous, so establish the newly authenticated
    # user's context here. Person properties belong on the person, never the
    # login event; exception autocapture inside the block inherits this ID.
    with analytics.request_context(user.id):
        analytics.identify(user.id, {
            "email": user.email,
            "name": user.name,
            "plan": user.plan,
        })
        analytics.capture("user_logged_in", {"is_returning": is_returning})

    return _issue_session(db, user, request, response)


@router.post("/refresh", response_model=Token, dependencies=[Depends(refresh_rate_limit)])
def refresh(request: Request, response: Response, db: Session = Depends(get_db)):
    """Exchange a valid refresh cookie for a new access token, rotating the
    refresh token itself in the process (each one is single-use).

    Reuse of an already-rotated-away token is treated as a signal of theft:
    every refresh token for that user is revoked, forcing a real re-login
    everywhere rather than silently trusting a token that shouldn't exist
    anymore."""
    raw_token = request.cookies.get(REFRESH_COOKIE_NAME)
    if not raw_token:
        raise HTTPException(status_code=401, detail="Not authenticated")

    row = db.query(RefreshToken).filter(RefreshToken.token_hash == hash_opaque_token(raw_token)).first()
    if row is None:
        _clear_refresh_cookie(response)
        raise HTTPException(status_code=401, detail="Session expired — please log in again")

    if row.revoked_at is not None:
        # Reuse of a rotated-away token — revoke everything for this user.
        db.query(RefreshToken).filter(
            RefreshToken.user_id == row.user_id, RefreshToken.revoked_at.is_(None)
        ).update({"revoked_at": datetime.utcnow()})
        db.commit()
        _clear_refresh_cookie(response)
        raise HTTPException(status_code=401, detail="Session expired — please log in again")

    if row.expires_at < datetime.utcnow():
        _clear_refresh_cookie(response)
        raise HTTPException(status_code=401, detail="Session expired — please log in again")

    _verify_csrf_header(request, row)

    user = db.query(User).filter(User.id == row.user_id, User.is_active == True).first()
    if user is None:
        _clear_refresh_cookie(response)
        raise HTTPException(status_code=401, detail="Session expired — please log in again")

    row.revoked_at   = datetime.utcnow()
    row.last_used_at = datetime.utcnow()
    db.commit()

    return _issue_session(db, user, request, response)


@router.post("/logout", dependencies=[Depends(logout_rate_limit)])
def logout(request: Request, response: Response, db: Session = Depends(get_db)):
    """Real server-side session revocation — clearing localStorage client-side
    used to be the entire "logout," which left the access token valid for up
    to 7 days and the refresh cookie (now) valid for 30. This actually kills
    the session."""
    raw_token = request.cookies.get(REFRESH_COOKIE_NAME)
    if raw_token:
        row = db.query(RefreshToken).filter(RefreshToken.token_hash == hash_opaque_token(raw_token)).first()
        if row is not None and row.revoked_at is None:
            _verify_csrf_header(request, row)
            row.revoked_at = datetime.utcnow()
            db.commit()
    _clear_refresh_cookie(response)
    return {"detail": "Logged out"}


@router.get("/me", response_model=UserResponse)
def get_me(current_user: User = Depends(get_current_user)):
    """Return the authenticated user's profile."""
    return current_user


@router.post("/verify-email", dependencies=[Depends(verify_email_rate_limit)])
def verify_email(data: VerifyEmailRequest, db: Session = Depends(get_db)):
    user = _consume_action_token(db, data.token, "verify_email")
    user.email_verified = True
    db.commit()
    analytics.capture("email_verified", distinct_id=user.id)
    return {"detail": "Email verified"}


@router.post("/resend-verification", dependencies=[Depends(resend_verification_rate_limit)])
def resend_verification(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if current_user.email_verified:
        return {"detail": "Email already verified"}
    token = _create_action_token(db, current_user, "verify_email", EMAIL_VERIFICATION_TTL_HOURS)
    _send_verification_email(current_user, token)
    analytics.capture("verification_email_resent")
    return {"detail": "Verification email sent"}


@router.post("/forgot-password", dependencies=[Depends(forgot_password_rate_limit)])
def forgot_password(data: ForgotPasswordRequest, db: Session = Depends(get_db)):
    """Always returns the same response whether or not the email exists —
    the alternative (a distinct "no account with that email" error) lets an
    attacker enumerate registered emails one guess at a time."""
    email = data.email.strip().lower()
    user = db.query(User).filter(User.email == email).first()
    if user is not None and user.is_active:
        token = _create_action_token(db, user, "reset_password", PASSWORD_RESET_TTL_HOURS)
        _send_reset_email(user, token)
    return {"detail": "If an account exists for that email, we've sent a password reset link."}


@router.post("/reset-password", dependencies=[Depends(reset_password_rate_limit)])
def reset_password(data: ResetPasswordRequest, db: Session = Depends(get_db)):
    user = _consume_action_token(db, data.token, "reset_password")
    user.password_hash = hash_password(data.new_password)
    # A password reset is frequently prompted by suspected compromise —
    # kill every existing session rather than leaving old ones valid.
    db.query(RefreshToken).filter(
        RefreshToken.user_id == user.id, RefreshToken.revoked_at.is_(None)
    ).update({"revoked_at": datetime.utcnow()})
    db.commit()
    analytics.capture("password_reset", distinct_id=user.id)
    return {"detail": "Password reset. Please log in with your new password."}


# ── Magic link (passwordless) ─────────────────────────────────────────────────
# The plan page's account gate (pages/PlanPreview.jsx). Most ad visitors are
# in Instagram's in-app browser on iPhone, where creating a password is
# painful — so it's email only. The account is created when the link is
# opened, and the preview plan rides along server-side because the link
# opens in a different browser than the one that generated it.

_EMAIL_RE = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"


class MagicLinkBody(BaseModel):
    email: str = Field(..., min_length=3, max_length=255)
    # Both or neither: the anonymous preview to save into the garage.
    build: Optional[BuildCreate] = None
    plan:  Optional[ModPlan] = None

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: str) -> str:
        v = v.strip().lower()
        if not re.match(_EMAIL_RE, v):
            raise ValueError("Invalid email address")
        return v


class MagicLinkVerifyResponse(Token):
    build_id:        Optional[int] = None
    # The account already used its free build, so the plan wasn't saved.
    build_limit_hit: bool = False


def _send_magic_link_email(email: str, raw_token: str, plan: Optional[ModPlan]) -> None:
    link = f"{settings.frontend_url}/auth/magic?token={raw_token}"
    footnote = (f"This link works once and expires in {MAGIC_LINK_TTL_HOURS} hours. "
                "Didn't request it? You can ignore this email.")
    if plan is not None:
        vehicle = f"{plan.year} {plan.make} {plan.model}"
        n = len(plan.mods)
        text, html = action_email(
            preheader=f"{n} mods, staged and priced for your {vehicle}.",
            heading=f"Your {vehicle} plan is ready",
            paragraphs=[
                f"{n} mods, in the order to do them, with real price ranges — "
                f"estimated ${plan.total_min:,.0f}–${plan.total_max:,.0f}.",
                "Tap below to open the full plan. It's saved to your free garage, "
                "where you can check off each mod as you go.",
            ],
            button_label="Open my full plan",
            url=link,
            footnote=footnote,
        )
        subject = f"Your {vehicle} build plan"
    else:
        text, html = action_email(
            preheader="Your CarModz AI sign-in link.",
            heading="Sign in to CarModz AI",
            paragraphs=["Tap below to sign in. No password needed."],
            button_label="Sign in",
            url=link,
            footnote=footnote,
        )
        subject = "Your CarModz AI sign-in link"
    send_email(to=email, subject=subject, text=text, html=html)


@router.post("/magic-link", status_code=202, dependencies=[Depends(magic_link_rate_limit)])
def request_magic_link(data: MagicLinkBody, db: Session = Depends(get_db)):
    """Emails a single-use sign-in link. Doesn't reveal whether an account
    exists — the same link signs in an existing account or creates one."""
    if (data.build is None) != (data.plan is None):
        raise HTTPException(status_code=422, detail="Send both build and plan, or neither")
    if data.plan is not None and len(data.plan.mods) > MAX_SAVED_PREVIEW_MODS:
        raise HTTPException(status_code=422, detail="Too many mods in plan")

    raw = generate_opaque_token()
    db.add(MagicLinkRequest(
        email=data.email,
        token_hash=hash_opaque_token(raw),
        pending_build=(
            {"build": data.build.model_dump(), "plan": data.plan.model_dump()}
            if data.plan is not None else None
        ),
        expires_at=datetime.utcnow() + timedelta(hours=MAGIC_LINK_TTL_HOURS),
    ))
    db.commit()

    _send_magic_link_email(data.email, raw, data.plan)
    analytics.capture("magic_link_requested", {"with_plan": data.plan is not None})
    return {"sent": True}


class MagicLinkVerifyBody(BaseModel):
    token: str = Field(..., min_length=1)


@router.post("/magic-link/verify", response_model=MagicLinkVerifyResponse,
             dependencies=[Depends(magic_link_verify_rate_limit)])
def verify_magic_link(data: MagicLinkVerifyBody, request: Request, response: Response,
                      db: Session = Depends(get_db)):
    row = (
        db.query(MagicLinkRequest)
        .filter(MagicLinkRequest.token_hash == hash_opaque_token(data.token))
        .first()
    )
    if row is None:
        raise HTTPException(status_code=400, detail="This link is invalid.")
    if row.used_at is not None:
        raise HTTPException(status_code=400, detail="This link has already been used.")
    if row.expires_at < datetime.utcnow():
        raise HTTPException(status_code=400, detail="This link has expired. Please request a new one.")
    row.used_at = datetime.utcnow()
    db.commit()

    user = db.query(User).filter(User.email == row.email).first()
    is_new = user is None
    if is_new:
        # No password: an unguessable random one is stored (the column is
        # required). They can set a real one any time via forgot-password.
        user = User(
            name=row.email.split("@")[0][:200] or "Driver",
            email=row.email,
            password_hash=hash_password(generate_opaque_token()),
            email_verified=True,   # opening the emailed link proves the inbox
        )
        db.add(user)
    elif not user.is_active:
        raise HTTPException(status_code=403, detail="Account disabled")
    else:
        user.email_verified = True
    user.last_login_at = datetime.utcnow()
    db.commit()
    db.refresh(user)

    build_id, limit_hit = None, False
    if row.pending_build:
        try:
            build = save_preview_build(
                db, BuildCreate(**row.pending_build["build"]), ModPlan(**row.pending_build["plan"]), user,
            )
            build_id = build.id
        except HTTPException as e:
            if e.status_code != 403:
                raise
            limit_hit = True

    with analytics.request_context(user.id):
        analytics.identify(user.id, {"email": user.email, "name": user.name, "plan": user.plan})
        analytics.capture("user_signed_up" if is_new else "user_logged_in", {"method": "magic_link"})
        if build_id is not None:
            analytics.capture("build_saved_from_preview", {"method": "magic_link", "build_id": build_id})

    token = _issue_session(db, user, request, response)
    return MagicLinkVerifyResponse(**token.model_dump(), build_id=build_id, build_limit_hit=limit_hit)
