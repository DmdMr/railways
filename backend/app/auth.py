import asyncio
import os
import secrets
import time
from collections import defaultdict, deque
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Literal, Optional

from dotenv import load_dotenv
from fastapi import Cookie, Depends, Response
from passlib.context import CryptContext
from sqlalchemy import literal_column, select
from sqlalchemy.exc import IntegrityError

from backend.app.api.errors import api_error
from backend.app.db.database import (
    engine,
    sessions,
    sessions_collection,
    users,
    users_collection,
)

env_path = Path(__file__).resolve().parent / ".env"
load_dotenv(dotenv_path=env_path)

SESSION_COOKIE_NAME = "session_id"
SESSION_TTL_DAYS = int(os.getenv("SESSION_TTL_DAYS", "7"))
COOKIE_SECURE = os.getenv("SESSION_COOKIE_SECURE", "false").lower() == "true"
COOKIE_SAMESITE = os.getenv("SESSION_COOKIE_SAMESITE", "lax")
PASSWORD_HASH_SCHEME = os.getenv("PASSWORD_HASH_SCHEME", "pbkdf2_sha256")
PASSWORD_HASH_ROUNDS = int(os.getenv("PASSWORD_HASH_ROUNDS", "390000"))
BOOTSTRAP_ADMIN_USERNAME = os.getenv("BOOTSTRAP_ADMIN_USERNAME")
BOOTSTRAP_ADMIN_PASSWORD = os.getenv("BOOTSTRAP_ADMIN_PASSWORD")

# Часовой пояс приложения: смены считаются по местному времени (Екатеринбург по умолчанию).
APP_TIMEZONE_NAME = os.getenv("APP_TIMEZONE", "Asia/Yekaterinburg")
try:  # Python >= 3.9
    APP_TZ = timezone.utc if APP_TIMEZONE_NAME.upper() == "UTC" else __import__(
        "zoneinfo", fromlist=["ZoneInfo"]
    ).ZoneInfo(APP_TIMEZONE_NAME)
except Exception:  # noqa: BLE001 — fallback для систем без tzdata
    APP_TZ = timezone(timedelta(hours=5))


def app_now() -> datetime:
    return datetime.now(APP_TZ)


def app_today() -> date:
    return app_now().date()


def editable_work_dates() -> set[str]:
    """Даты, которые редактор может менять: сегодня и вчера по местному времени."""
    today = app_today()
    return {(today - timedelta(days=offset)).isoformat() for offset in (0, 1)}


USER_ROLE_EDITOR = "editor"
USER_ROLE_ADMIN = "admin"
USER_ROLE_VIEWER = "viewer"
# Новые роли: планировщик (заполняет план на собрании) и фактовик (вносит факт).
USER_ROLE_PLANNER = "planner"
USER_ROLE_FACTOR = "factor"
UserRole = Literal["viewer", "editor", "planner", "factor", "admin"]

VALID_ROLES = {USER_ROLE_VIEWER, USER_ROLE_EDITOR, USER_ROLE_PLANNER,
               USER_ROLE_FACTOR, USER_ROLE_ADMIN}

# Роли, которым разрешена запись в журнал (как раньше — editor/admin, плюс новые)
WRITER_ROLES = (USER_ROLE_EDITOR, USER_ROLE_ADMIN, USER_ROLE_PLANNER, USER_ROLE_FACTOR)
# Роли, которые могут создавать заявки плана
PLAN_ROLES = (USER_ROLE_PLANNER, USER_ROLE_EDITOR, USER_ROLE_ADMIN)


def is_writer_role(role: str) -> bool:
    return role in WRITER_ROLES

PASSWORD_CONTEXT = CryptContext(
    schemes=[PASSWORD_HASH_SCHEME],
    deprecated="auto",
    pbkdf2_sha256__default_rounds=PASSWORD_HASH_ROUNDS,
)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def hash_password(password: str) -> str:
    return PASSWORD_CONTEXT.hash(password)


def verify_password(password: str, password_hash: str) -> bool:
    if not password_hash:
        return False

    try:
        return PASSWORD_CONTEXT.verify(password, password_hash)
    except Exception:
        return False


async def create_session(user_id: str):
    session_id = secrets.token_urlsafe(48)
    now = utc_now()
    expires_at = now + timedelta(days=SESSION_TTL_DAYS)
    await sessions_collection.insert_one(
        {
            "session_id": session_id,
            "user_id": user_id,
            "created_at": now,
            "expires_at": expires_at,
        }
    )
    return session_id, expires_at


def _session_user(session_id):
    # Match the indexed expression even for server-side prepared statements.
    sid = (
        literal_column("sessions.data->>'session_id'")
        if engine.dialect.name == "postgresql"
        else sessions.c.data["session_id"].as_string()
    )
    stmt = (
        select(users.c._id, users.c.data)
        .select_from(
            sessions.join(users, sessions.c.data["user_id"].as_string() == users.c._id)
        )
        .where(
            sid == session_id,
            sessions.c.data["expires_at"].as_string() > utc_now().isoformat(),
            users.c.data["is_active"].as_boolean().is_(True),
        )
    )
    with engine.connect() as conn:
        row = conn.execute(stmt).first()
    return {**row.data, "_id": row._id} if row else None


async def resolve_current_user(session_id: Optional[str]):
    if not session_id:
        return None
    user = await asyncio.to_thread(_session_user, session_id)
    if not user:
        await sessions_collection.delete_one({"session_id": session_id})
        return None

    return {
        "id": user["_id"],
        "username": user["username"],
        "role": user.get("role", USER_ROLE_EDITOR),
        "permissions": user.get("permissions", {}),
        "created_at": user.get("created_at"),
        "updated_at": user.get("updated_at"),
        "is_active": user.get("is_active", True),
    }


async def get_current_user(
    session_id: Optional[str] = Cookie(default=None, alias=SESSION_COOKIE_NAME),
):
    return await resolve_current_user(session_id)


async def require_current_user(current_user=Depends(get_current_user)):
    if not current_user:
        raise api_error(401, "AUTH_REQUIRED")
    return current_user


require_auth = require_current_user


def viewer_context():
    return {
        "id": None,
        "username": None,
        "role": USER_ROLE_VIEWER,
        "created_at": None,
        "updated_at": None,
        "is_active": True,
        "is_authenticated": False,
    }


async def get_auth_context(current_user=Depends(get_current_user)):
    if not current_user:
        return viewer_context()

    return {**current_user, "is_authenticated": True}


def require_role(*roles: UserRole):
    async def _require_role(current_user=Depends(require_current_user)):
        user_role = current_user.get("role", USER_ROLE_EDITOR)
        if user_role not in roles:
            raise api_error(403, "ACCESS_DENIED")
        return current_user

    return _require_role


require_admin_user = require_role(USER_ROLE_ADMIN)
require_editor_user = require_role(*WRITER_ROLES)
require_plan_user = require_role(*PLAN_ROLES)


async def bootstrap_first_admin():
    try:
        return await _bootstrap()
    except IntegrityError:
        # Concurrent workers may attempt the same unique administrator login.
        if await users_collection.find_one({"role": USER_ROLE_ADMIN}):
            return False
        raise


async def _bootstrap():
    admin_exists = await users_collection.count_documents(
        {"role": USER_ROLE_ADMIN}, limit=1
    )
    if admin_exists:
        return False

    if not BOOTSTRAP_ADMIN_USERNAME or not BOOTSTRAP_ADMIN_PASSWORD:
        return False

    username = BOOTSTRAP_ADMIN_USERNAME.strip()
    if not username:
        return False

    username_lower = username.lower()
    existing_user = await users_collection.find_one(
        {"username_lower": username_lower}, {"_id": 1}
    )
    if existing_user:
        return False

    now = utc_now()
    user_id = secrets.token_hex(12)
    await users_collection.insert_one(
        {
            "_id": user_id,
            "username": username,
            "username_lower": username_lower,
            "password_hash": hash_password(BOOTSTRAP_ADMIN_PASSWORD),
            "role": USER_ROLE_ADMIN,
            "is_active": True,
            "created_at": now,
            "updated_at": now,
        }
    )
    return True


def set_session_cookie(response: Response, session_id: str, expires_at: datetime):
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=session_id,
        httponly=True,
        secure=COOKIE_SECURE,
        samesite=COOKIE_SAMESITE,
        expires=expires_at,
        path="/",
    )


def clear_session_cookie(response: Response):
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        httponly=True,
        secure=COOKIE_SECURE,
        samesite=COOKIE_SAMESITE,
    )


# ---------------------------------------------------------------------------
# Rate limiting для входа (защита от перебора паролей) и чистка сессий
# ---------------------------------------------------------------------------

LOGIN_RATE_LIMIT_ATTEMPTS = int(os.getenv("LOGIN_RATE_LIMIT_ATTEMPTS", "10"))
LOGIN_RATE_LIMIT_WINDOW_SECONDS = int(os.getenv("LOGIN_RATE_LIMIT_WINDOW_SECONDS", "60"))

_login_attempts: dict[str, deque] = defaultdict(deque)
_last_expired_purge = 0.0


def _purge_expired_sessions() -> None:
    """Удаляет просроченные сессии (не чаще раза в минуту)."""
    global _last_expired_purge
    now = time.monotonic()
    if now - _last_expired_purge < 60:
        return
    _last_expired_purge = now
    try:
        sessions_collection.delete_many_sync(
            {"expires_at": {"$lt": utc_now()}}
        )
    except Exception:  # noqa: BLE001 — фоновая очистка не должна ломать вход
        pass


def check_login_rate_limit(client_ip: str) -> None:
    """Поднимает api_error(429), если слишком много неудачных попыток входа."""
    if LOGIN_RATE_LIMIT_ATTEMPTS <= 0:
        return
    now = time.monotonic()
    window_start = now - LOGIN_RATE_LIMIT_WINDOW_SECONDS
    attempts = _login_attempts[client_ip]
    while attempts and attempts[0] < window_start:
        attempts.popleft()
    if len(attempts) >= LOGIN_RATE_LIMIT_ATTEMPTS:
        raise api_error(429, "RATE_LIMITED", "Слишком много попыток входа. Повторите позже.")


def note_failed_login(client_ip: str) -> None:
    if LOGIN_RATE_LIMIT_ATTEMPTS <= 0:
        return
    _login_attempts[client_ip].append(time.monotonic())
    _purge_expired_sessions()


def reset_login_attempts(client_ip: str) -> None:
    _login_attempts.pop(client_ip, None)
